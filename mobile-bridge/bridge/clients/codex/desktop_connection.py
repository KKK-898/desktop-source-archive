"""Choose a verified desktop transport without starting another executor."""
import sys
import threading
import time

from bridge.clients.codex.ipc import DesktopIPC, IPCConnectionError, IPCError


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
    def __init__(self, path, on_event=None, on_disconnect=None, *, modern_allowed=True):
        self.path = str(path)
        self.on_event = on_event or (lambda event: None)
        self.on_disconnect = on_disconnect or (lambda: None)
        self.legacy = DesktopIPC(path, self._legacy_event, self.on_disconnect)
        self.selected = None
        self.modern_allowed = modern_allowed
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

    def connect(self):
        with self.lock:
            if self.failure and (not self.failure.retryable or time.monotonic() < self.retry_at):
                raise self.failure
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
                        raise IPCConnectionError(
                            config['error'], config.get('code', 'desktop_modern_unavailable'),
                            retryable=False) from error
                candidate = modern_client(config, self.on_event, self.on_disconnect)
                try:
                    candidate.connect()
                except IPCError as error:
                    candidate.close()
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
