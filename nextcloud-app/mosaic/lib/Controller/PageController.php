<?php

declare(strict_types=1);

namespace OCA\Mosaic\Controller;

use OCA\Mosaic\AppInfo\Application;
use OCP\AppFramework\Controller;
use OCP\AppFramework\Http\Attribute\NoAdminRequired;
use OCP\AppFramework\Http\Attribute\NoCSRFRequired;
use OCP\AppFramework\Http\ContentSecurityPolicy;
use OCP\AppFramework\Http\TemplateResponse;
use OCP\IConfig;
use OCP\IRequest;
use OCP\IURLGenerator;
use OCP\IUserSession;
use OCP\L10N\IFactory;

final class PageController extends Controller
{
    public function __construct(
        IRequest $request,
        private readonly IUserSession $userSession,
        private readonly IURLGenerator $urlGenerator,
        private readonly IFactory $l10nFactory,
        private readonly IConfig $config,
    ) {
        parent::__construct(Application::APP_ID, $request);
    }

    #[NoAdminRequired]
    #[NoCSRFRequired]
    public function index(int $item = 0): TemplateResponse
    {
        \OCP\Util::addScript(Application::APP_ID, 'mosaic');
        \OCP\Util::addStyle(Application::APP_ID, 'mosaic');

        $uid = $this->userSession->getUser()?->getUID() ?? '';
        $apiBase = rtrim($this->urlGenerator->linkToRoute('mosaic.Page.index'), '/');
        $davBase = rtrim($this->urlGenerator->getAbsoluteURL('/remote.php/dav/files/' . rawurlencode($uid)), '/');

        $rawLang = (string) $this->config->getSystemValue('force_language', '');
        if ($rawLang === '' && $uid !== '') {
            $rawLang = (string) $this->config->getUserValue($uid, 'core', 'lang', '');
        }
        if ($rawLang === '') {
            $rawLang = (string) $this->l10nFactory->get('core')->getLanguageCode();
        }
        $lang = str_starts_with(strtolower(trim($rawLang)), 'hu') ? 'hu' : 'en';

        $response = new TemplateResponse(Application::APP_ID, 'index', [
            'uid' => $uid,
            'apiBase' => $apiBase,
            'davBase' => $davBase,
            'lang' => $lang,
            'initialItem' => max(0, $item),
        ]);

        $csp = new ContentSecurityPolicy();
        $csp->addAllowedImageDomain('data:');
        $csp->addAllowedImageDomain('blob:');
        $csp->addAllowedMediaDomain("'self'");
        $csp->addAllowedMediaDomain('blob:');
        $response->setContentSecurityPolicy($csp);
        $response->cacheFor(0);

        return $response;
    }
}
