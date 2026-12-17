"""Wire protocol for the Allwinner F1C200s AIO screen (firmware "Smart Monitor v0.0.2").

Transport: USB CDC ACM serial (virtual COM port).
Packet layout (little-endian), 8-byte header:

    5a a5  [cmd]  00  [len:4 LE]  [payload:len]

Video frames (0x85) carry H.264 Annex B, Baseline, 320x320, level 2.1.
SPS+PPS+IDR in one packet == one keyframe. The screen blanks when the stream
stops, so a static image must be looped.
"""
import struct

MAGIC = b"\x5a\xa5"

CMD_BRIGHTNESS = 0x80
CMD_FW_VERSION = 0x81
CMD_FRAME = 0x85
CMD_RESOLUTION = 0x90

START4 = b"\x00\x00\x00\x01"
START3 = b"\x00\x00\x01"

# Reference SPS/PPS from the vendor app; re-sending verbatim works.
REF_SPS = bytes.fromhex("67 42 c0 15 8c 8d 40 a0 52 40 3c 22 11 a8")
REF_PPS = bytes.fromhex("68 ce 3c 80")


def packet(cmd: int, payload: bytes = b"") -> bytes:
    """Build a wire packet for `cmd`."""
    return MAGIC + bytes((cmd, 0x00)) + struct.pack("<I", len(payload)) + payload


def nal_type(nal: bytes) -> int:
    return nal[0] & 0x1F if nal else -1


def iter_nals(h264: bytes):
    """Yield NAL payloads (start codes stripped) from an Annex-B byte string."""
    n = len(h264)
    i = 0
    while i < n:
        p4 = h264.find(START4, i)
        p3 = h264.find(START3, i)
        cands = [p for p in (p4, p3) if p != -1]
        if not cands:
            break
        start = min(cands)
        sc = 4 if (p4 != -1 and (p3 == -1 or p4 <= p3)) else 3
        nxt = start + sc
        p4n = h264.find(START4, nxt)
        p3n = h264.find(START3, nxt)
        ends = [p for p in (p4n, p3n) if p != -1]
        end = min(ends) if ends else n
        yield h264[nxt:end]
        i = end


def split_nals(h264: bytes) -> list:
    """Keep only SPS(7)/PPS(8)/IDR(5), re-framed with 4-byte start codes."""
    return [START4 + nal for nal in iter_nals(h264) if nal and nal_type(nal) in (5, 7, 8)]


def keyframe(h264: bytes) -> bytes:
    """Reduce encoded output to a single SPS+PPS+IDR keyframe blob."""
    return b"".join(split_nals(h264))


class AUReader:
    """Incrementally parse Annex-B into complete access units (each ends on an IDR).

    With the all-intra encoder (keyint=1, repeat-headers=1) every access unit is
    SPS+PPS+IDR, exactly what the device expects per 0x85 packet.
    """

    def __init__(self):
        self._buf = b""
        self._nals = []
        self._want_start = True

    def push(self, data: bytes) -> list:
        self._buf += data
        out = []
        while True:
            if self._want_start:
                if self._buf.startswith(START4):
                    self._buf = self._buf[4:]
                elif self._buf.startswith(START3):
                    self._buf = self._buf[3:]
                else:
                    break
                self._want_start = False
                continue
            p4 = self._buf.find(START4)
            p3 = self._buf.find(START3)
            cands = [p for p in (p4, p3) if p != -1]
            if not cands:
                break
            pos = min(cands)
            nal = self._buf[:pos]
            self._buf = self._buf[pos:]
            self._want_start = True
            if nal:
                self._nals.append(nal)
                if nal_type(nal) == 5:  # IDR closes the access unit
                    out.append(b"".join(START4 + x for x in self._nals))
                    self._nals = []
        return out
