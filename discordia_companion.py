#!/usr/bin/env python3
"""
Discordia Host — Agente de Controle Virtual Xbox 360 (System Tray / Background)
===============================================================================

Roda silenciosamente em segundo plano na bandeja do Windows (System Tray),
escutando exclusivamente em `ws://127.0.0.1:8765` e emulando até 4 controles
Xbox 360 virtuais via ViGEmBus (`vgamepad`) para o Remote Play do Discordia.

Inclui:
• Lazy-loading seguro do `vgamepad` (sem import no topo para evitar pop-ups nativos).
• Verificação real de conexão ao barramento `ViGEmBus` (`driverReady` verdadeiro).
• Reporte explícito de erros `{ "type": "companion:error", "message": ... }` via WebSocket e log local.
• Auto-instalação de 1 clique do `ViGEmBusSetup_x64.msi` embutido.
"""

import argparse
import asyncio
import ctypes
import hmac
import json
import logging
import math
import os
import re
import socket
import subprocess
import sys
import tempfile
import threading
import time
from typing import Any, Dict, List, Optional, Tuple

import websockets

# Suporte opcional para ícone na Bandeja do Sistema (System Tray)
try:
    import pystray
    from PIL import Image, ImageDraw

    HAS_TRAY = True
except ImportError:
    HAS_TRAY = False

HOST = "127.0.0.1"  # SOMENTE loopback: nunca exponha em 0.0.0.0 (rede local/internet)
PORT = 8765
SINGLE_INSTANCE_MUTEX = "Global\\DiscordiaHostCompanionMutex_v1"

# ─── Validação de Origin (Defesa em profundidade junto ao bind estrito 127.0.0.1) ─
# Permite conexões locais legítimas do Electron (Origin ausente, "null", file://, app://),
# servidores locais de desenvolvimento (http://localhost, http://127.0.0.1) e deploys Vercel.
ALLOWED_ORIGIN_EXACT = {
    "",
    "null",
    "file://",
    "app://",
    "app://discordia",
} | {o.strip().rstrip("/") for o in os.environ.get("DISCORDIA_ALLOWED_ORIGINS", "").split(",") if o.strip()}

ALLOWED_ORIGIN_PATTERNS = [
    re.compile(r"^file://.*$", re.IGNORECASE),
    re.compile(r"^app://[a-z0-9._-]*$", re.IGNORECASE),
    re.compile(r"^https?://(localhost|127\.0\.0\.1)(:\d{1,5})?$", re.IGNORECASE),
    re.compile(r"^https://([a-z0-9-]+\.)*vercel\.app$", re.IGNORECASE),
]

TRUSTED_WEB_ORIGIN_PATTERNS = [
    re.compile(r"^https?://(localhost|127\.0\.0\.1)(:\d{1,5})?$", re.IGNORECASE),
    re.compile(r"^https://([a-z0-9-]+\.)*vercel\.app$", re.IGNORECASE),
]

MAX_SLOT = 4
MAX_BUTTONS = 17
AUTH_TIMEOUT_SECONDS = 5.0


def _resolve_log_file() -> str:
    base = os.environ.get("APPDATA") or tempfile.gettempdir()
    log_dir = os.path.join(base, "Discordia")
    try:
        os.makedirs(log_dir, exist_ok=True)
        return os.path.join(log_dir, "companion.log")
    except Exception:
        return os.path.join(tempfile.gettempdir(), "discordia_companion.log")


LOG_FILE_PATH = _resolve_log_file()

_handlers: List[logging.Handler] = [logging.StreamHandler()]
try:
    _handlers.append(logging.FileHandler(LOG_FILE_PATH, encoding="utf-8"))
except Exception:
    pass

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [DiscordiaHost] %(levelname)s: %(message)s",
    datefmt="%Y-%m-%d %H:%M:%S",
    handlers=_handlers,
)
logger = logging.getLogger("discordia_host")


def silent_exception_hook(exc_type, exc_value, exc_traceback):
    """Garante que exceções não tratadas nunca abram pop-ups de erro no Windows."""
    if issubclass(exc_type, KeyboardInterrupt):
        sys.__excepthook__(exc_type, exc_value, exc_traceback)
        return
    logger.error("Exceção não tratada capturada:", exc_info=(exc_type, exc_value, exc_traceback))


sys.excepthook = silent_exception_hook


def parse_session_token() -> Optional[str]:
    """Lê token de sessão opcional (--session-token ou DISCORDIA_SESSION_TOKEN)."""
    parser = argparse.ArgumentParser(add_help=False)
    parser.add_argument("--session-token", dest="session_token", default=None)
    args, _ = parser.parse_known_args()
    raw = args.session_token or os.environ.get("DISCORDIA_SESSION_TOKEN") or ""
    token = raw.strip()
    return token if len(token) >= 16 else None


SESSION_TOKEN: Optional[str] = parse_session_token()


def is_origin_allowed(origin: Optional[str]) -> bool:
    if origin is None:
        return True
    cleaned = origin.strip()
    if cleaned.lower() in ALLOWED_ORIGIN_EXACT:
        return True
    normalized = cleaned.rstrip("/")
    if normalized.lower() in ALLOWED_ORIGIN_EXACT:
        return True
    return any(p.match(normalized) for p in ALLOWED_ORIGIN_PATTERNS)


def is_trusted_web_origin(origin: Optional[str]) -> bool:
    """Origens HTTPS/localhost explícitas validadas pelo navegador."""
    if not origin:
        return False
    normalized = origin.strip().rstrip("/")
    return any(p.match(normalized) for p in TRUSTED_WEB_ORIGIN_PATTERNS)


def get_request_origin(websocket: Any) -> Optional[str]:
    """Lê o header Origin nas APIs nova (websockets>=13) e legada."""
    request = getattr(websocket, "request", None)
    headers = getattr(request, "headers", None) if request is not None else None
    if headers is None:
        headers = getattr(websocket, "request_headers", None)
    if headers is None:
        return None
    return headers.get("Origin")


def clamp(val: float, low: float, high: float) -> float:
    return max(low, min(high, val))


def parse_slot(value: Any) -> Optional[int]:
    """Slot válido: inteiro 1..4 (aceita int ou float inteiro; rejeita bool)."""
    if isinstance(value, bool):
        return None
    if isinstance(value, float) and value.is_integer():
        value = int(value)
    if isinstance(value, int) and 1 <= value <= MAX_SLOT:
        return value
    return None


def _coerce_clamped_list(values: Any, target_len: int, low: float, high: float, slice_only: bool = False) -> Optional[List[float]]:
    """
    Converte uma lista de entradas de gamepad sem descartar pacotes de controles mobile/TV
    com mais de 17 botões ou eixos levemente fora de [-1, 1].
    """
    if not isinstance(values, list):
        return None
    sliced = values[:target_len]
    out: List[float] = []
    for v in sliced:
        if isinstance(v, bool):
            out.append(1.0 if v else 0.0)
        elif isinstance(v, (int, float)) and math.isfinite(v):
            out.append(clamp(float(v), low, high))
        else:
            out.append(0.0)
    if not slice_only and len(out) < target_len:
        out.extend([0.0] * (target_len - len(out)))
    return out


def sanitize_gamepad_state(data: Dict[str, Any]) -> Optional[Dict[str, Any]]:
    """Normaliza slot/buttons/axes/triggers aplicando slice e clamp sem descartar controles não-padrão."""
    raw_slot = data.get("slot", data.get("player", 1))
    slot = parse_slot(raw_slot)
    if slot is None:
        return None

    buttons = _coerce_clamped_list(data.get("buttons", []), MAX_BUTTONS, 0.0, 1.0, slice_only=False)
    axes = _coerce_clamped_list(data.get("axes", [0.0, 0.0, 0.0, 0.0]), 4, -1.0, 1.0, slice_only=False)
    if buttons is None or axes is None:
        return None

    raw_triggers = data.get("triggers")
    if isinstance(raw_triggers, list) and len(raw_triggers) >= 2:
        triggers = _coerce_clamped_list(raw_triggers, 2, 0.0, 1.0, slice_only=False) or [buttons[6], buttons[7]]
    else:
        triggers = [buttons[6], buttons[7]]

    return {
        "type": "gamepad:state",
        "slot": slot,
        "buttons": buttons,
        "axes": axes,
        "triggers": triggers,
    }


# Mapeamento do índice padrão W3C Standard Gamepad -> Constantes XInput / vgamepad.XUSB_BUTTON
XINPUT_BUTTON_MAP = {
    0: 0x1000,   # XUSB_GAMEPAD_A
    1: 0x2000,   # XUSB_GAMEPAD_B
    2: 0x4000,   # XUSB_GAMEPAD_X
    3: 0x8000,   # XUSB_GAMEPAD_Y
    4: 0x0100,   # XUSB_GAMEPAD_LEFT_SHOULDER
    5: 0x0200,   # XUSB_GAMEPAD_RIGHT_SHOULDER
    # 6 = LT (gatilho analógico esquerdo)
    # 7 = RT (gatilho analógico direito)
    8: 0x0020,   # XUSB_GAMEPAD_BACK
    9: 0x0010,   # XUSB_GAMEPAD_START
    10: 0x0040,  # XUSB_GAMEPAD_LEFT_THUMB
    11: 0x0080,  # XUSB_GAMEPAD_RIGHT_THUMB
    12: 0x0001,  # XUSB_GAMEPAD_DPAD_UP
    13: 0x0002,  # XUSB_GAMEPAD_DPAD_DOWN
    14: 0x0004,  # XUSB_GAMEPAD_DPAD_LEFT
    15: 0x0008,  # XUSB_GAMEPAD_DPAD_RIGHT
    16: 0x0400,  # XUSB_GAMEPAD_GUIDE
}


def hide_console_window_if_needed() -> None:
    """Garante que nenhuma janela preta de terminal fique aberta no Windows."""
    if os.name != "nt" or "--console" in sys.argv:
        return
    try:
        hwnd = ctypes.windll.kernel32.GetConsoleWindow()
        if hwnd:
            ctypes.windll.user32.ShowWindow(hwnd, 0)  # SW_HIDE = 0
    except Exception:
        pass


def ensure_single_instance() -> Optional[int]:
    """Evita múltiplas instâncias concorrentes do DiscordiaHost.exe na porta 8765."""
    if os.name != "nt":
        return None
    try:
        kernel32 = ctypes.windll.kernel32
        mutex = kernel32.CreateMutexW(None, False, SINGLE_INSTANCE_MUTEX)
        last_error = kernel32.GetLastError()
        if last_error == 183:  # ERROR_ALREADY_EXISTS
            logger.info("Outra instância do DiscordiaHost já está em execução. Encerrando duplicata.")
            sys.exit(0)
        return mutex
    except Exception:
        return None


# ─── Lazy Loading do ViGEmBus (referência global `vg`) e Auto-Instalação ──────

vg: Any = None
_driver_ready: bool = False
_last_driver_error: Optional[str] = None
VIGEM_ERROR_NONE = 0x20000000


def find_vigem_msi() -> Optional[str]:
    """Localiza o instalador ViGEmBusSetup_x64.msi embutido ou nos diretórios da aplicação."""
    search_dirs: List[str] = []

    if getattr(sys, "frozen", False):
        meipass = getattr(sys, "_MEIPASS", None)
        if meipass:
            search_dirs.append(meipass)
            search_dirs.append(os.path.join(meipass, "vgamepad"))
        exe_dir = os.path.dirname(sys.executable)
        search_dirs.append(exe_dir)
        search_dirs.append(os.path.join(exe_dir, "resources"))
        search_dirs.append(os.path.join(exe_dir, "vgamepad"))

    script_dir = os.path.dirname(os.path.abspath(__file__))
    search_dirs.append(script_dir)
    search_dirs.append(os.path.join(script_dir, "vgamepad"))

    for base_dir in search_dirs:
        if not os.path.exists(base_dir):
            continue
        candidates = [
            os.path.join(base_dir, "vgamepad", "win", "vigem", "install", "x64", "ViGEmBusSetup_x64.msi"),
            os.path.join(base_dir, "win", "vigem", "install", "x64", "ViGEmBusSetup_x64.msi"),
            os.path.join(base_dir, "vigem", "install", "x64", "ViGEmBusSetup_x64.msi"),
            os.path.join(base_dir, "ViGEmBusSetup_x64.msi"),
        ]
        for c in candidates:
            if os.path.isfile(c):
                logger.info("ViGEmBusSetup_x64.msi localizado em: %s", c)
                return os.path.abspath(c)

        for root, _dirs, files in os.walk(base_dir):
            for file in files:
                if file.lower() == "vigembussetup_x64.msi":
                    found = os.path.abspath(os.path.join(root, file))
                    logger.info("ViGEmBusSetup_x64.msi localizado via busca em: %s", found)
                    return found

    return None


def _probe_vigem_bus_connection(vg_mod: Any) -> Tuple[bool, Optional[str]]:
    """
    Testa a conexão REAL com o driver de kernel ViGEmBus no Windows.
    `import vgamepad` apenas carrega a DLL cliente; aqui validamos `vigem_connect` no barramento.
    """
    # 1) Tenta validar diretamente via funções nativas vigem_alloc + vigem_connect da DLL do vgamepad
    try:
        from vgamepad.win import vigem_client as vc  # type: ignore

        client = vc.vigem_alloc()
        if not client:
            return False, "Falha ao alocar cliente ViGEm (vigem_alloc retornou nulo)."
        try:
            err = vc.vigem_connect(client)
            if err != VIGEM_ERROR_NONE:
                return (
                    False,
                    f"Driver ViGEmBus não encontrado ou inativo no Windows (código 0x{int(err) & 0xFFFFFFFF:08X}). Instale o driver ViGEmBus.",
                )
            vc.vigem_disconnect(client)
            return True, None
        finally:
            try:
                vc.vigem_free(client)
            except Exception:
                pass
    except ImportError:
        pass
    except Exception as e:
        logger.warning("Probe via vigem_client falhou, tentando fallback VX360Gamepad: %s", e)

    # 2) Fallback: instancia e libera rapidamente um VX360Gamepad real para confirmar o barramento
    try:
        test_pad = vg_mod.VX360Gamepad()
        del test_pad
        return True, None
    except Exception as e:
        return False, f"Falha ao conectar ao barramento ViGEmBus: {e}"


def get_vgamepad() -> Any:
    """Importa `vgamepad` de forma lazy no escopo global (`global vg`) e valida o barramento ViGEmBus."""
    global vg, _driver_ready, _last_driver_error
    if vg is not None and _driver_ready:
        return vg

    try:
        # Limpa módulos parciais caso uma tentativa anterior tenha falhado antes da instalação do driver
        if vg is None:
            for mod_name in list(sys.modules.keys()):
                if mod_name == "vgamepad" or mod_name.startswith("vgamepad."):
                    del sys.modules[mod_name]

        import vgamepad as _imported_vg  # Lazy import fora do topo do arquivo!

        ok, err_msg = _probe_vigem_bus_connection(_imported_vg)
        if not ok:
            vg = None
            _driver_ready = False
            _last_driver_error = err_msg or "Barramento ViGEmBus indisponível."
            logger.warning("ViGEmBus indisponível: %s", _last_driver_error)
            return None

        vg = _imported_vg
        _driver_ready = True
        _last_driver_error = None
        logger.info("Módulo vgamepad carregado e barramento ViGEmBus conectado com sucesso!")
        return vg
    except Exception as e:
        vg = None
        _driver_ready = False
        _last_driver_error = f"ViGEmBus não instalado ou inacessível: {e}"
        logger.warning("Falha ao inicializar vgamepad/ViGEmBus: %s", e)
        return None


def is_driver_ready(force_probe: bool = False) -> bool:
    """Retorna True SOMENTE se `vgamepad` importou e conectou de fato ao barramento ViGEmBus."""
    global vg, _driver_ready
    if force_probe:
        vg = None
        _driver_ready = False
    if _driver_ready and vg is not None:
        return True
    return get_vgamepad() is not None


def get_last_driver_error() -> Optional[str]:
    return _last_driver_error


def install_vigem_driver() -> Tuple[bool, Optional[str]]:
    """Dispara a instalação com elevação (UAC) do ViGEmBusSetup_x64.msi embutido."""
    global vg, _driver_ready, _last_driver_error
    msi_path = find_vigem_msi()
    if not msi_path:
        msg = "ViGEmBusSetup_x64.msi não foi encontrado nos recursos do DiscordiaHost."
        logger.error(msg)
        _last_driver_error = msg
        return False, msg

    logger.info("Executando instalação com UAC do ViGEmBus: %s", msi_path)
    try:
        cmd = f'Start-Process msiexec.exe -ArgumentList \'/i "{msi_path}" /passive /norestart\' -Verb RunAs -Wait'
        res = subprocess.run(
            ["powershell", "-NoProfile", "-NonInteractive", "-Command", cmd],
            capture_output=True,
            timeout=180,
        )
        logger.info("Processo msiexec finalizado via PowerShell com código: %s", res.returncode)
    except Exception as e:
        logger.warning("Falha ao aguardar via PowerShell, tentando ShellExecuteW: %s", e)
        try:
            rc = ctypes.windll.shell32.ShellExecuteW(
                None, "runas", "msiexec.exe", f'/i "{msi_path}" /passive /norestart', None, 1
            )
            if rc <= 32:
                msg = f"Instalação cancelada ou recusada pelo UAC (código {rc})."
                _last_driver_error = msg
                return False, msg
            time.sleep(6)
        except Exception as e2:
            msg = f"Erro ao executar instalador do ViGEmBus: {e2}"
            logger.error(msg)
            _last_driver_error = msg
            return False, msg

    time.sleep(2.5)
    vg = None
    _driver_ready = False
    ready = is_driver_ready(force_probe=True)
    return ready, None if ready else (_last_driver_error or "O driver ViGEmBus ainda não respondeu após a instalação.")


# ─── Emulação de Controles Xbox 360 Virtuais ────────────────────────────────

class Xbox360Emulator:
    def __init__(self, slot: int = 1) -> None:
        self.slot = slot
        self.gamepad: Any = None
        self._init_gamepad()

    def _init_gamepad(self) -> None:
        global vg, _driver_ready, _last_driver_error
        if self.gamepad is not None:
            return
        mod = get_vgamepad()
        if mod is None or vg is None:
            raise RuntimeError(_last_driver_error or "Driver ViGEmBus não está instalado ou ativo.")
        try:
            logger.info("Inicializando controle virtual Xbox 360 (Slot %d) via ViGEmBus...", self.slot)
            self.gamepad = vg.VX360Gamepad()
            self.reset()
            _driver_ready = True
            _last_driver_error = None
            logger.info("Controle Xbox 360 Virtual pronto no Windows (Slot %d)!", self.slot)
        except Exception as e:
            self.gamepad = None
            _driver_ready = False
            _last_driver_error = f"Falha ao criar controle Xbox 360 no Slot {self.slot}: {e}"
            logger.error(_last_driver_error, exc_info=True)
            raise RuntimeError(_last_driver_error) from e

    def reset(self) -> None:
        """Solta todos os botões, gatilhos e analógicos imediatamente."""
        if self.gamepad is not None:
            self.gamepad.reset()
            self.gamepad.update()

    def apply_state(self, payload: Dict[str, Any]) -> None:
        if self.gamepad is None:
            self._init_gamepad()

        buttons: List[float] = payload.get("buttons") or []
        axes: List[float] = payload.get("axes") or [0.0, 0.0, 0.0, 0.0]
        triggers: List[float] = payload.get("triggers") or []

        try:
            # 1) Atualiza botões digitais XInput
            for idx, xusb_btn in XINPUT_BUTTON_MAP.items():
                pressed = idx < len(buttons) and float(buttons[idx]) > 0.5
                if pressed:
                    self.gamepad.press_button(button=xusb_btn)
                else:
                    self.gamepad.release_button(button=xusb_btn)

            # 2) Atualiza gatilhos analógicos (LT = índice 6, RT = índice 7)
            lt_val = float(triggers[0]) if len(triggers) >= 1 else (float(buttons[6]) if len(buttons) > 6 else 0.0)
            rt_val = float(triggers[1]) if len(triggers) >= 2 else (float(buttons[7]) if len(buttons) > 7 else 0.0)
            lt_clamped = clamp(lt_val, 0.0, 1.0)
            rt_clamped = clamp(rt_val, 0.0, 1.0)

            if hasattr(self.gamepad, "left_trigger_float"):
                self.gamepad.left_trigger_float(value_float=lt_clamped)
                self.gamepad.right_trigger_float(value_float=rt_clamped)
            else:
                self.gamepad.left_trigger(value=int(round(lt_clamped * 255)))
                self.gamepad.right_trigger(value=int(round(rt_clamped * 255)))

            # 3) Atualiza analógicos (No navegador, Y negativo é para cima; no XInput, Y positivo é para cima)
            lx = clamp(float(axes[0]) if len(axes) > 0 else 0.0, -1.0, 1.0)
            ly = clamp(-float(axes[1]) if len(axes) > 1 else 0.0, -1.0, 1.0)
            rx = clamp(float(axes[2]) if len(axes) > 2 else 0.0, -1.0, 1.0)
            ry = clamp(-float(axes[3]) if len(axes) > 3 else 0.0, -1.0, 1.0)

            self.gamepad.left_joystick_float(x_value_float=lx, y_value_float=ly)
            self.gamepad.right_joystick_float(x_value_float=rx, y_value_float=ry)

            # 4) Envia pacote de estado para o driver ViGEmBus
            self.gamepad.update()
        except Exception as e:
            err_msg = f"Erro ao aplicar estado no Slot {self.slot}: {e}"
            logger.error(err_msg, exc_info=True)
            # Invalida instância caso o barramento tenha sido reiniciado
            self.gamepad = None
            raise RuntimeError(err_msg) from e


class MultiGamepadManager:
    """Gerencia até 4 controles virtuais simultâneos de Xbox 360 (Slots 1 a 4)."""

    def __init__(self) -> None:
        self.controllers: Dict[int, Xbox360Emulator] = {}

    def get_or_create(self, slot: int = 1) -> Xbox360Emulator:
        if slot < 1 or slot > MAX_SLOT:
            slot = 1
        ctrl = self.controllers.get(slot)
        if ctrl is None:
            ctrl = Xbox360Emulator(slot=slot)
            self.controllers[slot] = ctrl
        elif ctrl.gamepad is None:
            ctrl._init_gamepad()
        return ctrl

    def disconnect(self, slot: int) -> None:
        ctrl = self.controllers.pop(slot, None)
        if ctrl is not None:
            try:
                logger.info("Desconectando controle virtual do Slot %d...", slot)
                ctrl.reset()
            except Exception as e:
                logger.error("Erro ao desconectar controle do Slot %d: %s", slot, e)
            finally:
                ctrl.gamepad = None

    def reset_slot(self, slot: int) -> None:
        ctrl = self.controllers.get(slot)
        if ctrl is not None:
            try:
                ctrl.reset()
            except Exception as e:
                logger.warning("Erro ao resetar Slot %d: %s", slot, e)

    def reset_all(self) -> None:
        for slot, ctrl in list(self.controllers.items()):
            try:
                ctrl.reset()
            except Exception as e:
                logger.warning("Erro ao resetar Slot %d: %s", slot, e)

    def apply_state(self, payload: Dict[str, Any]) -> None:
        slot = parse_slot(payload.get("slot"))
        if slot is None:
            raise ValueError(f"Slot inválido recebido: {payload.get('slot')!r}")
        ctrl = self.get_or_create(slot)
        ctrl.apply_state(payload)


def create_tray_icon_image() -> "Image.Image":
    """Desenha um ícone estilizado de gamepad roxo/verde para a bandeja do Windows."""
    size = 64
    img = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    draw = ImageDraw.Draw(img)
    draw.ellipse((4, 4, 60, 60), fill=(88, 101, 242, 255), outline=(35, 165, 90, 255), width=4)
    draw.rounded_rectangle((14, 22, 50, 44), radius=8, fill=(255, 255, 255, 255))
    draw.rectangle((20, 29, 28, 33), fill=(88, 101, 242, 255))
    draw.rectangle((22, 27, 26, 35), fill=(88, 101, 242, 255))
    draw.ellipse((36, 31, 41, 36), fill=(35, 165, 90, 255))
    draw.ellipse((42, 27, 47, 32), fill=(218, 55, 60, 255))
    return img


class CompanionServer:
    def __init__(self) -> None:
        self.manager = MultiGamepadManager()
        self.loop: Optional[asyncio.AbstractEventLoop] = None
        self.stop_event: Optional[asyncio.Event] = None
        self.tray_icon: Any = None
        self._last_error_sent_at: float = 0.0
        self._last_error_text: str = ""

    async def _send_error(self, websocket: Any, message: str, force: bool = False) -> None:
        """Envia `companion:error` ao frontend sem inundar o socket a 120 Hz se o mesmo erro persistir."""
        now = time.monotonic()
        if not force and message == self._last_error_text and (now - self._last_error_sent_at) < 1.5:
            return
        self._last_error_text = message
        self._last_error_sent_at = now
        try:
            await websocket.send(
                json.dumps({
                    "type": "companion:error",
                    "message": message,
                    "driverReady": _driver_ready,
                })
            )
        except Exception:
            pass

    async def _send_status(self, websocket: Any, installed: Optional[bool] = None) -> None:
        ready = is_driver_ready()
        payload: Dict[str, Any] = {
            "type": "companion:status",
            "driverReady": ready,
        }
        if installed is not None:
            payload["installed"] = installed
        err = get_last_driver_error()
        if not ready and err:
            payload["error"] = err
        try:
            await websocket.send(json.dumps(payload))
        except Exception:
            pass

    async def handle_client(self, websocket: Any) -> None:
        peer = getattr(websocket, "remote_address", ("127.0.0.1", 0))
        origin = get_request_origin(websocket)

        # 1) Bind + verificação estrita de loopback
        peer_host = peer[0] if isinstance(peer, (tuple, list)) and peer else ""
        if peer_host not in ("127.0.0.1", "::1", "localhost"):
            logger.warning("Conexão recusada de endereço não-loopback: %s", peer)
            await websocket.close(code=1008, reason="loopback only")
            return

        # 2) Validação de Origin (permite None/null, file://, app://, http://localhost, http://127.0.0.1 e https://*.vercel.app)
        if not is_origin_allowed(origin):
            logger.warning("Conexão recusada: Origin não autorizado (%s).", origin)
            await websocket.close(code=1008, reason="origin not allowed")
            return

        # 3) Token de sessão opcional: exigido apenas se configurado E a conexão não vier de Origin web confiável
        if SESSION_TOKEN is not None and not is_trusted_web_origin(origin):
            try:
                first_raw = await asyncio.wait_for(websocket.recv(), timeout=AUTH_TIMEOUT_SECONDS)
                first_msg = json.loads(first_raw) if isinstance(first_raw, (str, bytes)) else None
            except Exception as e:
                logger.warning("Handshake de autenticação falhou (%s, origin=%s): %s", peer, origin, e)
                await websocket.close(code=1008, reason="auth required")
                return

            presented = first_msg.get("token") if isinstance(first_msg, dict) and first_msg.get("type") == "auth" else None
            if not isinstance(presented, str) or not hmac.compare_digest(presented, SESSION_TOKEN):
                logger.warning("Token de sessão inválido recebido (%s, origin=%s).", peer, origin)
                await websocket.close(code=1008, reason="invalid session token")
                return

        logger.info("Cliente Discordia conectado (%s, origin=%s).", peer, origin or "ausente")

        # Desativa algoritmo de Nagle (TCP_NODELAY = 1) para latência sub-milissegundo
        try:
            transport = getattr(websocket, "transport", None)
            sock = transport.get_extra_info("socket") if transport else getattr(websocket, "socket", None)
            if sock:
                sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        except Exception as e:
            logger.debug("Não foi possível configurar TCP_NODELAY: %s", e)

        # Envia status REAL do barramento ViGEmBus ao conectar
        await self._send_status(websocket)

        try:
            async for raw_message in websocket:
                try:
                    data = json.loads(raw_message)
                except (json.JSONDecodeError, TypeError) as e:
                    await self._send_error(websocket, f"JSON inválido recebido: {e}")
                    continue
                if not isinstance(data, dict):
                    continue

                msg_type = data.get("type")
                if msg_type == "auth":
                    continue

                if msg_type == "gamepad:state":
                    clean = sanitize_gamepad_state(data)
                    if clean is None:
                        await self._send_error(
                            websocket,
                            f"Pacote gamepad:state rejeitado na sanitização (slot={data.get('slot')!r}).",
                        )
                        continue
                    try:
                        self.manager.apply_state(clean)
                        if data.get("ack") is True:
                            await websocket.send(
                                json.dumps({
                                    "type": "gamepad:ack",
                                    "action": "gamepad:state",
                                    "slot": clean["slot"],
                                    "driverReady": True,
                                })
                            )
                    except Exception as e:
                        logger.error("Falha em gamepad:state: %s", e)
                        await self._send_error(websocket, str(e), force=bool(data.get("ack")))

                elif msg_type == "gamepad:connect":
                    slot = parse_slot(data.get("slot", 1))
                    if slot is None:
                        await self._send_error(websocket, f"Slot inválido em gamepad:connect: {data.get('slot')!r}", force=True)
                        continue
                    try:
                        self.manager.get_or_create(slot)
                        await self._send_status(websocket)
                        if data.get("ack") is True:
                            await websocket.send(
                                json.dumps({
                                    "type": "gamepad:ack",
                                    "action": "gamepad:connect",
                                    "slot": slot,
                                    "driverReady": True,
                                })
                            )
                    except Exception as e:
                        logger.error("Falha em gamepad:connect (Slot %d): %s", slot, e)
                        await self._send_error(websocket, str(e), force=True)

                elif msg_type == "gamepad:disconnect":
                    slot = parse_slot(data.get("slot"))
                    if slot is not None:
                        self.manager.disconnect(slot)

                elif msg_type == "gamepad:release":
                    if data.get("slot") is None:
                        self.manager.reset_all()
                    else:
                        slot = parse_slot(data.get("slot"))
                        if slot is not None:
                            self.manager.reset_slot(slot)

                elif msg_type == "driver:install":
                    logger.info("Solicitação de instalação do driver ViGEmBus recebida via WebSocket.")
                    loop = asyncio.get_running_loop()
                    success, err_msg = await loop.run_in_executor(None, install_vigem_driver)
                    await self._send_status(websocket, installed=True)
                    if not success and err_msg:
                        await self._send_error(websocket, err_msg, force=True)

                elif msg_type == "gamepad:ping":
                    ready = is_driver_ready()
                    pong_payload: Dict[str, Any] = {
                        "type": "gamepad:pong",
                        "status": "ready" if ready else "driver_missing",
                        "driverReady": ready,
                    }
                    err = get_last_driver_error()
                    if not ready and err:
                        pong_payload["error"] = err
                    await websocket.send(json.dumps(pong_payload))

        except websockets.exceptions.ConnectionClosed:
            pass
        except Exception as e:
            logger.error("Erro inesperado na sessão WebSocket (%s): %s", peer, e, exc_info=True)
            await self._send_error(websocket, f"Erro interno no Companion: {e}", force=True)
        finally:
            self.manager.reset_all()
            logger.info("Conexão encerrada (%s). Controles virtuais resetados.", peer)

    async def run_async_server(self) -> None:
        self.loop = asyncio.get_running_loop()
        self.stop_event = asyncio.Event()
        ready = is_driver_ready()
        logger.info(
            "Status real do barramento ViGEmBus na inicialização: %s (log=%s)",
            "Pronto" if ready else f"Indisponível ({get_last_driver_error()})",
            LOG_FILE_PATH,
        )
        async with websockets.serve(
            self.handle_client,
            HOST,
            PORT,
            compression=None,
            max_size=32768,
            ping_interval=15,
            ping_timeout=15,
        ):
            logger.info("Servidor WebSocket ativo em ws://%s:%d (suporte a até 4 controles)", HOST, PORT)
            await self.stop_event.wait()
        self.manager.reset_all()

    def request_stop(self) -> None:
        self.manager.reset_all()
        if self.loop and self.stop_event:
            self.loop.call_soon_threadsafe(self.stop_event.set)
        if self.tray_icon:
            try:
                self.tray_icon.stop()
            except Exception:
                pass

    def run(self) -> None:
        if not HAS_TRAY:
            asyncio.run(self.run_async_server())
            return

        server_thread = threading.Thread(
            target=lambda: asyncio.run(self.run_async_server()),
            daemon=True,
        )
        server_thread.start()

        menu = pystray.Menu(
            pystray.MenuItem("🟢 Discordia Host (Até 4 Controles)", lambda: None, enabled=False),
            pystray.MenuItem(
                "Resetar Todos os Controles Virtuais",
                lambda _icon, _item: self.manager.reset_all(),
            ),
            pystray.Menu.SEPARATOR,
            pystray.MenuItem(
                "Encerrar Discordia Host",
                lambda _icon, _item: self.request_stop(),
            ),
        )
        self.tray_icon = pystray.Icon(
            "DiscordiaHost",
            create_tray_icon_image(),
            "Discordia Host — Remote Play 4P (127.0.0.1:8765)",
            menu,
        )
        self.tray_icon.run()


if __name__ == "__main__":
    _mutex = ensure_single_instance()
    hide_console_window_if_needed()
    try:
        server = CompanionServer()
        server.run()
    except KeyboardInterrupt:
        pass
    except Exception as e:
        logger.error("Erro fatal no DiscordiaHost: %s", e, exc_info=True)
        sys.exit(0)
