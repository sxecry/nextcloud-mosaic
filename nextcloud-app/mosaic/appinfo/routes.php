<?php

declare(strict_types=1);

return [
    'routes' => [
        ['name' => 'Page#index', 'url' => '/', 'verb' => 'GET'],
        ['name' => 'Api#list', 'url' => '/api/list', 'verb' => 'GET'],
        ['name' => 'Api#item', 'url' => '/api/item/{fileid}', 'verb' => 'GET'],
        ['name' => 'Api#folder', 'url' => '/api/folder', 'verb' => 'GET'],
        ['name' => 'Api#preview', 'url' => '/api/preview', 'verb' => 'GET'],
        ['name' => 'Api#thumbs', 'url' => '/api/thumbs', 'verb' => 'GET'],
        ['name' => 'Api#view', 'url' => '/api/view/{fileid}', 'verb' => 'GET'],
        ['name' => 'Api#createShare', 'url' => '/api/share/{fileid}', 'verb' => 'POST'],
        ['name' => 'Api#deleteShare', 'url' => '/api/share/{fileid}', 'verb' => 'DELETE'],
        ['name' => 'Api#hidden', 'url' => '/api/hidden', 'verb' => 'GET'],
        ['name' => 'Api#toggleHide', 'url' => '/api/hide/{fileid}', 'verb' => 'POST'],
        ['name' => 'Api#aiPending', 'url' => '/api/ai/pending', 'verb' => 'GET'],
        ['name' => 'Api#aiSave', 'url' => '/api/ai/save', 'verb' => 'POST'],
        ['name' => 'Api#aiStats', 'url' => '/api/ai/stats', 'verb' => 'GET'],
        ['name' => 'PublicShare#show', 'url' => '/s/{token}', 'verb' => 'GET'],
        ['name' => 'PublicShare#raw', 'url' => '/s/{token}/raw', 'verb' => 'GET'],
    ],
];
