use std::fs::File;
use std::io::Read;
use std::path::Path;

const READ_LIMIT: usize = 128 * 1024; // 128 KB covers APP1 + embedded thumbnail on almost all phone JPEGs

pub struct ExifInfo {
    pub orientation: u16,
    pub thumbnail: Option<Vec<u8>>,
}

#[inline]
fn read_u16(data: &[u8], off: usize, le: bool) -> Option<u16> {
    let b = data.get(off..off + 2)?;
    Some(if le {
        u16::from_le_bytes([b[0], b[1]])
    } else {
        u16::from_be_bytes([b[0], b[1]])
    })
}

#[inline]
fn read_u32(data: &[u8], off: usize, le: bool) -> Option<u32> {
    let b = data.get(off..off + 4)?;
    Some(if le {
        u32::from_le_bytes([b[0], b[1], b[2], b[3]])
    } else {
        u32::from_be_bytes([b[0], b[1], b[2], b[3]])
    })
}

fn jpeg_dimensions(data: &[u8]) -> Option<(u16, u16)> {
    if data.len() < 4 || data[0] != 0xFF || data[1] != 0xD8 {
        return None;
    }
    let mut i = 2;
    while i + 3 < data.len() {
        if data[i] != 0xFF {
            i += 1;
            continue;
        }
        while i < data.len() && data[i] == 0xFF {
            i += 1;
        }
        if i >= data.len() {
            break;
        }
        let marker = data[i];
        i += 1;
        // Standalone markers
        if marker == 0xD8 || marker == 0xD9 || marker == 0x01 || (0xD0..=0xD7).contains(&marker) {
            continue;
        }
        if i + 2 > data.len() {
            break;
        }
        let seg_len = u16::from_be_bytes([data[i], data[i + 1]]) as usize;
        if seg_len < 2 || i + seg_len > data.len() {
            break;
        }
        // SOF0, SOF1, SOF2
        if marker == 0xC0 || marker == 0xC1 || marker == 0xC2 {
            if seg_len >= 7 && i + 7 <= data.len() {
                let h = u16::from_be_bytes([data[i + 3], data[i + 4]]);
                let w = u16::from_be_bytes([data[i + 5], data[i + 6]]);
                return Some((w, h));
            }
            return None;
        }
        i += seg_len;
    }
    None
}

fn parse_tiff(tiff: &[u8], min_thumb_dim: u16) -> ExifInfo {
    let mut info = ExifInfo {
        orientation: 1,
        thumbnail: None,
    };
    if tiff.len() < 8 {
        return info;
    }
    let le = match (tiff[0], tiff[1]) {
        (b'I', b'I') => true,
        (b'M', b'M') => false,
        _ => return info,
    };
    if read_u16(tiff, 2, le) != Some(42) {
        return info;
    }
    let ifd0_off = match read_u32(tiff, 4, le) {
        Some(o) => o as usize,
        None => return info,
    };
    let count0 = match read_u16(tiff, ifd0_off, le) {
        Some(c) => c as usize,
        None => return info,
    };
    let entries0_start = ifd0_off + 2;
    for idx in 0..count0 {
        let e = entries0_start + idx * 12;
        if e + 12 > tiff.len() {
            break;
        }
        let tag = read_u16(tiff, e, le).unwrap_or(0);
        if tag == 0x0112 {
            // Orientation (SHORT)
            if let Some(val) = read_u16(tiff, e + 8, le) {
                if (1..=8).contains(&val) {
                    info.orientation = val;
                }
            }
            break;
        }
    }

    // Offset to IFD1 (thumbnail IFD)
    let next_ifd_ptr = entries0_start + count0 * 12;
    let ifd1_off = match read_u32(tiff, next_ifd_ptr, le) {
        Some(o) if o > 0 => o as usize,
        _ => return info,
    };
    let count1 = match read_u16(tiff, ifd1_off, le) {
        Some(c) => c as usize,
        None => return info,
    };
    let mut thumb_offset: Option<usize> = None;
    let mut thumb_len: Option<usize> = None;
    let entries1_start = ifd1_off + 2;
    for idx in 0..count1 {
        let e = entries1_start + idx * 12;
        if e + 12 > tiff.len() {
            break;
        }
        let tag = read_u16(tiff, e, le).unwrap_or(0);
        match tag {
            0x0201 => thumb_offset = read_u32(tiff, e + 8, le).map(|v| v as usize),
            0x0202 => thumb_len = read_u32(tiff, e + 8, le).map(|v| v as usize),
            _ => {}
        }
    }

    if let (Some(off), Some(len)) = (thumb_offset, thumb_len) {
        if len >= 256 && off.checked_add(len).map_or(false, |end| end <= tiff.len()) {
            let slice = &tiff[off..off + len];
            if slice.len() >= 4 && slice[0] == 0xFF && slice[1] == 0xD8 {
                if let Some((w, h)) = jpeg_dimensions(slice) {
                    if w.max(h) >= min_thumb_dim {
                        info.thumbnail = Some(slice.to_vec());
                    }
                }
            }
        }
    }

    info
}

pub fn read_exif_info(path: &Path, min_thumb_dim: u16) -> ExifInfo {
    let info = ExifInfo {
        orientation: 1,
        thumbnail: None,
    };
    let mut file = match File::open(path) {
        Ok(f) => f,
        Err(_) => return info,
    };
    let mut buf = vec![0u8; READ_LIMIT];
    let n = match file.read(&mut buf) {
        Ok(n) => n,
        Err(_) => return info,
    };
    buf.truncate(n);
    parse_jpeg_exif(&buf, min_thumb_dim)
}

fn parse_jpeg_exif(buf: &[u8], min_thumb_dim: u16) -> ExifInfo {
    let mut info = ExifInfo {
        orientation: 1,
        thumbnail: None,
    };
    if buf.len() < 4 || buf[0] != 0xFF || buf[1] != 0xD8 {
        return info;
    }

    let mut i = 2;
    while i + 4 <= buf.len() {
        if buf[i] != 0xFF {
            break;
        }
        while i < buf.len() && buf[i] == 0xFF {
            i += 1;
        }
        // marker byte + 2 length bytes must all be inside the buffer
        if i + 3 > buf.len() {
            break;
        }
        let marker = buf[i];
        i += 1;
        // Stop at SOS (start of scan) or EOI
        if marker == 0xDA || marker == 0xD9 {
            break;
        }
        let seg_len = u16::from_be_bytes([buf[i], buf[i + 1]]) as usize;
        if seg_len < 2 || i + seg_len > buf.len() {
            break;
        }
        // APP1 marker containing "Exif\0\0"
        if marker == 0xE1 && seg_len > 8 {
            let payload = &buf[i + 2..i + seg_len];
            if payload.starts_with(b"Exif\0\0") {
                info = parse_tiff(&payload[6..], min_thumb_dim);
                return info;
            }
        }
        i += seg_len;
    }

    info
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample() -> Vec<u8> {
        // SOI, APP1 with a little-endian TIFF: IFD0 { Orientation = 6 }, no IFD1
        let mut tiff = b"II\x2a\x00\x08\x00\x00\x00\x01\x00".to_vec();
        tiff.extend_from_slice(&[0x12, 0x01, 3, 0, 1, 0, 0, 0, 6, 0, 0, 0]);
        tiff.extend_from_slice(&[0, 0, 0, 0]);
        let mut out = vec![0xFF, 0xD8, 0xFF, 0xE1];
        out.extend_from_slice(&((2 + 6 + tiff.len()) as u16).to_be_bytes());
        out.extend_from_slice(b"Exif\0\0");
        out.extend_from_slice(&tiff);
        out.extend_from_slice(&[0xFF, 0xD9]);
        out
    }

    #[test]
    fn reads_orientation() {
        assert_eq!(parse_jpeg_exif(&sample(), 160).orientation, 6);
    }

    #[test]
    fn fill_bytes_at_the_end_do_not_panic() {
        parse_jpeg_exif(&[0xFF, 0xD8, 0xFF, 0xFF, 0xE0, 0x00], 160);
    }

    #[test]
    fn truncated_or_corrupted_input_never_panics() {
        let base = sample();
        for end in 0..=base.len() {
            for pos in 0..end {
                for val in [0x00, 0x01, 0x7F, 0xFF] {
                    let mut b = base[..end].to_vec();
                    b[pos] = val;
                    parse_jpeg_exif(&b, 160);
                    jpeg_dimensions(&b);
                    parse_tiff(&b, 160);
                }
            }
        }
    }
}
