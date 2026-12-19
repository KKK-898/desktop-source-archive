"""Choose a verified desktop transport without starting another executor."""
import sys
import threading
import time

from bridge.clients.codex.ipc import DesktopIPC, IPCConnectionError, IPCError
from bridge.clients.codex import desktop_queue
from bridge.desktop_compatibility import DESKTOP_QUEUE_ERRORS


def discover_modern_desktop():
    if sys.platform != 'win32':
        return None
    from bridge.platforms.windows.codex_cdp import discover_codex_cdp
    return discover_codex_cdp()


def modern_client(config, on_event, on_disconnect):
    from bridge.clients.codex.desktop_cdp import ModernDesktopIPC
    return ModernDesktopIPC(config, on_event, on_disconnect)


class DesktopConnection:
    """Legacy IPC first; only a missing endpoint permits a modern fallback.

    Access denial, handshake failures and unknown outcomes must never select a
    second transport. Discovery does not launch, restart or modify the desktop.
    """
    def __init__(self, path, on_event=None, on_disconnect=None, *, modern_allowed=True, data_dir=None):
        self.path = str(path)
        self.on_event = on_event or (lambda event: None)
        self.on_disconnect = on_disconnect or (lambda: None)
        self.legacy = DesktopIPC(path, self._legacy_event, self.on_disconnect)
        self.selected = None
        self.modern_allowed = modern_allowed
        self.data_dir = data_dir
        self.lock = threading.RLock()
        self.failure = None
        self.retry_at = 0

    def _legacy_event(self, event):
        # A legacy peer cannot claim our private normalized-state schema.
        if event.get('method') != 'gaoge-desktop-state-changed':
            self.on_event(event)

    @property
    def is_modern(self):
        return self.selected is not None and self.selected is not self.legacy

    @property
    def client_id(self):
        return self.selected.client_id if self.selected is not None else None

    @property
    def capabilities(self):
        return getattr(self.selected, 'capabilities', None) if self.is_modern else None

    def allow_retry(self):
        with self.lock:
            self.failure = None
            self.retry_at = 0
            self.legacy.allow_retry()
            if self.selected is not None:
                self.selected.allow_retry()
                if not self.selected.client_id:
                    self.selected.close()
                    self.selected = None

    def _discovery_error(self, config):
        code = config.get('code', 'desktop_modern_unavailable')
        message = config['error']
        if code == 'desktop_version_unsupported' and self.data_dir is not None:
            from bridge.desktop_catalog import refresh_async
            refresh_async(self.data_dir)
        executable = config.get('queueExecutable')
        available = (code in DESKTOP_QUEUE_ERRORS and isinstance(executable, str)
                     and bool(executable) and desktop_queue.available(executable))
        if available and code == 'desktop_version_unsupported':
            message += ' 可通过纯文本队列发送消息；模型选择、附件和实时操作暂不可用。'
        error = IPCConnectionError(
            message, code, retryable=code in DESKTOP_QUEUE_ERRORS or code == 'desktop_debug_unavailable')
        if available:
            error.queue_executable = executable
        return error

    def connect(self):
        with self.lock:
            if self.failure and (not self.failure.retryable or time.monotonic() < self.retry_at):
                raise self.failure
            if self.failure or (self.is_modern and not self.client_id):
                # Re-discover the current process only on a read/connect path.
                self.allow_retry()
            try:
                if self.selected is not None:
                    self.selected.connect()
                    return
                try:
                    self.legacy.connect()
                    self.selected = self.legacy
                    return
                except IPCConnectionError as error:
                    if not self.modern_allowed or error.code != 'desktop_endpoint_missing':
                        raise
                    config = discover_modern_desktop()
                    if config is None:
                        raise
                    if config.get('error'):
                        raise self._discovery_error(config) from None
                candidate = modern_client(config, self.on_event, self.on_disconnect)
                try:
                    candidate.connect()
                except IPCError as error:
                    candidate.close()
                    if (getattr(error, 'code', None) == 'desktop_runtime_incompatible'
                            and (config.get('profile') or {}).get('layout')):
                        # Setup is read-only. Recheck the same GUI before offering
                        # an explicit queue; never resubmit a failed operation.
                        from bridge.platforms.windows.codex_cdp import reject_desktop_contract
                        if reject_desktop_contract(config):
                            fallback = discover_modern_desktop()
                            if fallback and fallback.get('error'):
                                raise self._discovery_error(fallback) from None
                    if getattr(error, 'code', None) == 'desktop_runtime_not_ready':
                        raise IPCConnectionError(str(error), error.code, retryable=True, stage='initialize') from error
                    if isinstance(error, IPCConnectionError):
                        raise
                    # Runtime installation only acquires read subscriptions;
                    # no chat creation or turn request has been submitted.
                    raise IPCConnectionError(
                        str(error), getattr(error, 'code', 'desktop_runtime_unavailable'),
                        retryable=False, stage='initialize') from error
                except Exception:
                    candidate.close()
                    raise
                self.selected = candidate
            except IPCConnectionError as error:
                self.failure = error
                self.retry_at = time.monotonic() + 15
                raise

    def owner(self, session_id, host='local'):
        self.connect()
        return self.selected.owner(session_id, host=host)

    def follow(self, session_id, owner, enabled=True, host='local'):
        self.connect()
        return self.selected.follow(session_id, owner, enabled=enabled, host=host)

    def request(self, method, params, target=None, host='local', timeout=15):
        # Sending never reconnects implicitly: losing the selected transport
        # after a write leaves an unknown result for the caller to reconcile.
        selected = self.selected
        if selected is None:
            raise IPCError('桌面连接已断开；请重新连接后再发送。')
        return selected.request(method, params, target=target, host=host, timeout=timeout)

    def close(self):
        with self.lock:
            selected, self.selected = self.selected, None
            if selected is not None and selected is not self.legacy:
                selected.close()
            self.legacy.close()
