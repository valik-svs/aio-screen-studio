//! Wire protocol for the Allwinner F1C200s AIO screen (firmware "Smart Monitor v0.0.2").
//!
//! Packet layout (little-endian), 8-byte header:
//! ```text
//! 5a a5  [cmd]  00  [len:4 LE]  [payload:len]
//! ```
//! Video frames (0x85) carry H.264 Annex B, Baseline, 320x320, level 2.1.
//! SPS+PPS+IDR in one packet == one keyframe.

pub const MAGIC: [u8; 2] = [0x5a, 0xa5];

pub const CMD_BRIGHTNESS: u8 = 0x80;
pub const CMD_FW_VERSION: u8 = 0x81;
pub const CMD_FRAME: u8 = 0x85;
pub const CMD_RESOLUTION: u8 = 0x90;

const START4: [u8; 4] = [0x00, 0x00, 0x00, 0x01];
const START3: [u8; 3] = [0x00, 0x00, 0x01];

pub fn packet(cmd: u8, payload: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(8 + payload.len());
    out.extend_from_slice(&MAGIC);
    out.push(cmd);
    out.push(0x00);
    out.extend_from_slice(&(payload.len() as u32).to_le_bytes());
    out.extend_from_slice(payload);
    out
}

pub fn nal_type(nal: &[u8]) -> u8 {
    if nal.is_empty() {
        0xff
    } else {
        nal[0] & 0x1f
    }
}

/// Return the earliest Annex-B start code in `hay` as `(index, code_len)`.
pub fn find_start(hay: &[u8]) -> Option<(usize, usize)> {
    let p4 = hay.windows(4).position(|w| w == START4).map(|i| (i, 4));
    let p3 = hay.windows(3).position(|w| w == START3).map(|i| (i, 3));
    match (p4, p3) {
        (Some(a), Some(b)) => Some(if a.0 <= b.0 { a } else { b }),
        (Some(a), None) => Some(a),
        (None, Some(b)) => Some(b),
        (None, None) => None,
    }
}

/// True if the Annex-B byte string contains an IDR slice (NAL type 5).
pub fn has_idr(h264: &[u8]) -> bool {
    let mut i = 0;
    let n = h264.len();
    while i < n {
        let (start, clen) = match find_start(&h264[i..]) {
            Some(v) => (i + v.0, v.1),
            None => break,
        };
        let ps = start + clen;
        let pe = match find_start(&h264[ps..]) {
            Some((rel, _)) => ps + rel,
            None => n,
        };
        if ps < pe && nal_type(&h264[ps..pe]) == 5 {
            return true;
        }
        i = ps;
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn packet_matches_vendor_init() {
        assert_eq!(
            packet(CMD_FW_VERSION, &[0x01]),
            [0x5a, 0xa5, 0x81, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01]
        );
        assert_eq!(
            packet(CMD_BRIGHTNESS, &[0x55]),
            [0x5a, 0xa5, 0x80, 0x00, 0x01, 0x00, 0x00, 0x00, 0x55]
        );
    }

    #[test]
    fn nal_type_detects_idr() {
        assert_eq!(nal_type(&[0x65, 0x88]), 5);
        assert_eq!(nal_type(&[0x41, 0x9a]), 1);
        assert_eq!(nal_type(&[0x67, 0x42]), 7);
        assert_eq!(nal_type(&[0x68, 0xce]), 8);
    }
}
