#!/usr/bin/env python3
"""Raidmax LM240 AIO cooler LCD client (Allwinner F1C200s + Tina Linux).

Fully reverse-engineered protocol (hardware-verified):
  Transport : USB CDC ACM serial (COM3), 1000000 baud, 8N1
  Packet    : 5a a5 [cmd] 00 [len:4 little-endian] [payload:len]
  Init      : 0x81 payload 01  -> device replies "Smart Monitor v0.0.2"
              0x90 payload 01  -> device replies 0x0140 0x0140 (320x320)
              0x80 payload <b> -> brightness, b = 0..255 (slider% * 2.55)
  Frame     : 0x85 payload = H.264 Annex B (Baseline 320x320) SPS+PPS+IDR
  NOTE      : the screen blanks when the stream stops -> loop the frame.

Usage: aio_screen_client.py <image> [fps=10] [seconds=0] [brightness=255]
"""
import os, shutil, serial, subprocess, sys, time

PORT = 'COM3'
BAUD = 1000000

def find_ffmpeg():
    p = os.environ.get('AIO_FFMPEG')
    if p and os.path.exists(p):
        return p
    vendor = r"C:\Program Files (x86)\My Program\ffmpeg.exe"
    if os.path.exists(vendor):
        return vendor
    p = shutil.which('ffmpeg')
    if p:
        return p
    raise SystemExit('ffmpeg not found. Install it, put it on PATH, or set AIO_FFMPEG.')

FFMPEG = find_ffmpeg()

def packet(cmd, payload):
    return bytes([0x5A, 0xA5, cmd, 0x00]) + len(payload).to_bytes(4, 'little') + payload

def encode_keyframe(image_path):
    cmd = [FFMPEG, '-hide_banner', '-loglevel', 'error', '-y', '-i', image_path,
           '-f', 'h264', '-c:v', 'libx264', '-profile:v', 'baseline', '-level', '2.1',
           '-pix_fmt', 'yuv420p', '-tune', 'stillimage', '-vf', 'scale=320:320',
           '-frames:v', '1', '-an', '-']
    r = subprocess.run(cmd, capture_output=True)
    if r.returncode != 0:
        sys.stderr.write(r.stderr.decode(errors='replace'))
        raise SystemExit('ffmpeg encode failed')
    return r.stdout

def split_nals(h264):
    """Annex B (3/4-byte start codes) -> keep SPS(7)/PPS(8)/IDR(5), 4-byte start codes."""
    out, i, n = [], 0, len(h264)
    while i < n:
        p4 = h264.find(b'\x00\x00\x00\x01', i); p3 = h264.find(b'\x00\x00\x01', i)
        if p4 == -1 and p3 == -1:
            break
        if p4 != -1 and (p3 == -1 or p4 <= p3):
            s, sc = p4, 4
        else:
            s, sc = p3, 3
        n4 = h264.find(b'\x00\x00\x00\x01', s + sc); n3 = h264.find(b'\x00\x00\x01', s + sc)
        c = [x for x in (n4, n3) if x != -1]
        e = min(c) if c else n
        nal = h264[s + sc:e]
        if nal and (nal[0] & 0x1F) in (5, 7, 8):
            out.append(b'\x00\x00\x00\x01' + nal)
        i = e
    return out

def main():
    img = sys.argv[1] if len(sys.argv) > 1 else os.path.join(os.path.dirname(os.path.abspath(__file__)), 'red.png')
    fps = int(sys.argv[2]) if len(sys.argv) > 2 else 10
    dur = float(sys.argv[3]) if len(sys.argv) > 3 else 0
    bright = max(0, min(255, int(sys.argv[4]) if len(sys.argv) > 4 else 255))

    keyframe = b''.join(split_nals(encode_keyframe(img)))
    print(f"image={img} fps={fps} brightness={bright} keyframe={len(keyframe)}B")

    ser = serial.Serial(PORT, 9600, timeout=0.2)
    ser.baudrate = BAUD
    time.sleep(0.05)
    for c, p in [(0x81, b'\x01'), (0x90, b'\x01'), (0x80, bytes([bright]))]:
        ser.write(packet(c, p))
        time.sleep(0.03)
    print("init sent; streaming... (Ctrl+C to stop)")

    start, i = time.time(), 0
    try:
        while True:
            if dur and time.time() - start >= dur:
                break
            ser.write(packet(0x85, keyframe))
            i += 1
            time.sleep(1.0 / fps)
    except KeyboardInterrupt:
        pass
    ser.close()
    print(f"\nstopped: {i} frames in {time.time()-start:.1f}s")

if __name__ == '__main__':
    main()
