//! The address of a wallet as a picture.

use timba_protocol::Address;

use crate::telegram::Upload;

/// Pixels of one square, and the empty squares around the code that a camera needs.
const SCALE: usize = 12;
const MARGIN: usize = 4;

pub fn photo(address: &Address) -> anyhow::Result<Upload> {
    let code = qrcode::QrCode::new(address.to_base58())?;
    let squares = code.width() + 2 * MARGIN;
    let is_dark = |x: usize, y: usize| {
        let inside = |at: usize| at.checked_sub(MARGIN).filter(|at| *at < code.width());
        inside(x).zip(inside(y)).is_some_and(|at| code[at] == qrcode::Color::Dark)
    };
    let mut pixels = Vec::with_capacity((squares * SCALE).pow(2));
    for y in 0..squares * SCALE {
        pixels.extend((0..squares * SCALE).map(|x| if is_dark(x / SCALE, y / SCALE) { 0 } else { u8::MAX }));
    }
    let side = u32::try_from(squares * SCALE)?;
    let mut bytes = Vec::new();
    let mut encoder = png::Encoder::new(&mut bytes, side, side);
    encoder.set_color(png::ColorType::Grayscale);
    encoder.set_depth(png::BitDepth::Eight);
    encoder.write_header()?.write_image_data(&pixels)?;
    Ok(Upload { name: "solana-deposit.png".into(), bytes })
}
