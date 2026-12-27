<?php

declare(strict_types=1);

namespace OCA\Mosaic\Listeners;

use OCA\Mosaic\AppInfo\Application;
use OCA\Mosaic\Service\HiddenFiles;
use OCP\AppFramework\Http\Events\BeforeTemplateRenderedEvent;
use OCP\AppFramework\Services\IInitialState;
use OCP\EventDispatcher\Event;
use OCP\EventDispatcher\IEventListener;
use OCP\IConfig;
use OCP\IUserSession;
use OCP\L10N\IFactory;

/**
 * @template-implements IEventListener<BeforeTemplateRenderedEvent>
 */
final class NavPinListener implements IEventListener
{
    public function __construct(
        private readonly IUserSession $userSession,
        private readonly IConfig $config,
        private readonly IFactory $l10nFactory,
        private readonly IInitialState $initialState,
        private readonly HiddenFiles $hiddenFiles,
    ) {
    }

    public function handle(Event $event): void
    {
        if (!$event instanceof BeforeTemplateRenderedEvent) {
            return;
        }
        if (!$this->userSession->isLoggedIn()) {
            return;
        }
        $uid = $this->userSession->getUser()?->getUID() ?? '';
        $rawLang = (string) $this->config->getSystemValue('force_language', '');
        if ($rawLang === '' && $uid !== '') {
            $rawLang = (string) $this->config->getUserValue($uid, 'core', 'lang', '');
        }
        if ($rawLang === '') {
            $rawLang = (string) $this->l10nFactory->get('core')->getLanguageCode();
        }
        $lang = str_starts_with(strtolower(trim($rawLang)), 'hu') ? 'hu' : 'en';
        $this->initialState->provideInitialState('lang', $lang);
        $this->initialState->provideInitialState('hidden', array_keys($this->hiddenFiles->get($uid)));
        \OCP\Util::addScript(Application::APP_ID, 'nav-pin');
        \OCP\Util::addStyle(Application::APP_ID, 'overlay');
        \OCP\Util::addScript(Application::APP_ID, 'files-viewer');
    }
}
