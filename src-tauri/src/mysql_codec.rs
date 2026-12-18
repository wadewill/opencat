//! Lossless conversion between MySQL wire values and IPC `CellValue`.
//!
//! T2 owns implementation. All BIGINT / UNSIGNED BIGINT / DECIMAL values must
//! remain string-backed `CellValue::Number`, binary columns must use
//! `CellValue::Bytes`, and JSON values must be emitted as `CellValue::Json`.

use crate::types::CellValue;

/// Truncates raw bytes to a bounded hexadecimal preview without interpreting
/// them as UTF-8, so legacy non-UTF8 payloads never panic or render as mojibake.
pub fn bytes_preview(bytes: &[u8], max_bytes: usize) -> String {
    let limit = bytes.len().min(max_bytes);
    let mut preview = String::with_capacity(limit * 3);
    for (index, byte) in bytes.iter().take(limit).enumerate() {
        if index > 0 {
            preview.push(' ');
        }
        use std::fmt::Write as _;
        let _ = write!(preview, "{byte:02X}");
    }
    if bytes.len() > limit {
        preview.push_str(" …");
    }
    preview
}

/// Builds the locked binary cell representation for arbitrary bytes.
pub fn encode_bytes(bytes: &[u8]) -> CellValue {
    CellValue::Bytes {
        hex: bytes.iter().map(|byte| format!("{byte:02x}")).collect(),
        byte_len: bytes.len(),
        preview: bytes_preview(bytes, 32),
    }
}

#[cfg(test)]
mod tests {
    use super::encode_bytes;
    use crate::types::CellValue;

    #[test]
    fn encodes_non_utf8_bytes_without_loss() {
        let encoded = encode_bytes(&[0xff, 0x00, 0xfe]);
        assert_eq!(
            encoded,
            CellValue::Bytes {
                hex: "ff00fe".to_string(),
                byte_len: 3,
                preview: "FF 00 FE".to_string(),
            }
        );
    }
}
