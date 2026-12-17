"""Serial transport for the AIO screen (USB CDC ACM)."""
import time

import serial
import serial.tools.list_ports as lp

from . import protocol as _p

AIO_VID = 0x1F3A


def find_port() -> str | None:
    for port in lp.comports():
        if getattr(port, "vid", None) == AIO_VID:
            return port.device
    return None


class Device:
    """Owns the COM port. Exactly one process may hold it at a time."""

    def __init__(self, port: str | None = None, baud: int = 1_000_000, timeout: float = 0.2):
        self.port = port or find_port() or "COM3"
        self.baud = baud
        self.timeout = timeout
        self._ser = None

    def open(self):
        if self._ser is not None:
            return self
        self._ser = serial.Serial(self.port, 9600, timeout=self.timeout)
        self._ser.baudrate = self.baud
        time.sleep(0.05)
        return self

    @property
    def is_open(self) -> bool:
        return self._ser is not None and self._ser.is_open

    def close(self):
        if self._ser is not None:
            try:
                self._ser.close()
            except Exception:
                pass
            self._ser = None

    def _write(self, data: bytes):
        self._ser.write(data)

    def init(self, brightness: int = 255):
        for cmd, payload in ((_p.CMD_FW_VERSION, b"\x01"),
                             (_p.CMD_RESOLUTION, b"\x01"),
                             (_p.CMD_BRIGHTNESS, bytes([brightness]))):
            self._write(_p.packet(cmd, payload))
            time.sleep(0.03)

    def set_brightness(self, value: int) -> int:
        v = max(0, min(255, int(value)))
        self._write(_p.packet(_p.CMD_BRIGHTNESS, bytes([v])))
        return v

    def send_frame(self, access_unit: bytes):
        self._write(_p.packet(_p.CMD_FRAME, access_unit))

    def _read_raw(self, timeout: float = 1.0) -> bytes:
        """Read whatever the device sends back within `timeout`."""
        self._ser.reset_input_buffer()
        deadline = time.time() + timeout
        buf = b""
        while time.time() < deadline:
            chunk = self._ser.read(64)
            if chunk:
                buf += chunk
            elif buf:
                break
        return buf

    def query_firmware(self) -> str:
        self._write(_p.packet(_p.CMD_FW_VERSION, b"\x01"))
        data = self._read_raw()
        text = data.decode(errors="replace")
        i = text.find("Smart")
        return text[i:] if i >= 0 else (text.strip("\x00\r\n ") or "unknown")

    def query_resolution(self):
        self._write(_p.packet(_p.CMD_RESOLUTION, b"\x01"))
        data = self._read_raw()
        if b"\x01\x40\x01\x40" in data:
            return 320, 320
        return None

    def __enter__(self):
        return self.open()

    def __exit__(self, *exc):
        self.close()
