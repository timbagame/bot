//! Reads the body of a Bot API call: JSON, URL encoded or multipart with files.

use std::io::Cursor;

use anyhow::{Context, Result};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};

/// Bot API numbers arrive as text in a multipart body, and nested objects as JSON text.
fn typed(name: &str, text: &str) -> Value {
    let looks_nested = text.starts_with('{') || text.starts_with('[');
    let free_text = matches!(name, "text" | "caption" | "title" | "query");
    if free_text || (!looks_nested && text.parse::<i64>().is_err() && text != "true" && text != "false") {
        return json!(text);
    }
    serde_json::from_str(text).unwrap_or_else(|_| json!(text))
}

fn find(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    haystack.windows(needle.len()).position(|window| window == needle)
}

/// A part of `Content-Disposition: form-data; name="photo"; filename=qr.png`, with quotes or not.
fn attribute(headers: &str, name: &str) -> Option<String> {
    let line = headers.lines().find(|line| line.to_ascii_lowercase().starts_with("content-disposition:"))?;
    let value = line.split(';').find_map(|part| part.trim().strip_prefix(name)?.strip_prefix('='))?;
    Some(value.trim_matches('"').to_owned())
}

/// The text in a QR code. A wrong address in it would send money to the wrong place, and two
/// libraries can draw the same text in different ways.
fn qr_text(image: &[u8]) -> Option<String> {
    let mut reader = png::Decoder::new(Cursor::new(image)).read_info().ok()?;
    let mut pixels = vec![0; reader.output_buffer_size()?];
    let frame = reader.next_frame(&mut pixels).ok()?;
    let samples = frame.color_type.samples();
    if frame.bit_depth != png::BitDepth::Eight {
        return None;
    }
    let (width, height) = (usize::try_from(frame.width).ok()?, usize::try_from(frame.height).ok()?);
    let dark = |x: usize, y: usize| pixels.get(y * frame.line_size + x * samples).copied().unwrap_or(u8::MAX);
    let mut picture = rqrr::PreparedImage::prepare_from_greyscale(width, height, dark);
    let grids = picture.detect_grids();
    let (_, text) = grids.first()?.decode().ok()?;
    Some(text)
}

/// A file in the transcript. Its name is part of it only when the bot chose one: a client library
/// makes up a name such as `photo.jpg` for bytes without a name.
fn upload(file: &str, content: &[u8]) -> Value {
    match qr_text(content) {
        Some(text) => json!({ "upload": "QR code", "says": text }),
        None => json!({ "upload": file, "bytes": content.len(), "sha256": hex::encode(Sha256::digest(content)) }),
    }
}

fn multipart(body: &[u8], boundary: &str) -> Result<Map<String, Value>> {
    let mut out = Map::new();
    let marker = format!("--{boundary}");
    let mut rest = body;
    while let Some(start) = find(rest, marker.as_bytes()) {
        rest = rest.get(start + marker.len()..).unwrap_or_default();
        if rest.starts_with(b"--") {
            break;
        }
        let end = find(rest, marker.as_bytes()).context("multipart body has no end")?;
        let part = rest.get(2..end.saturating_sub(2)).unwrap_or_default();
        let split = find(part, b"\r\n\r\n").context("multipart part has no headers")?;
        let headers = String::from_utf8_lossy(part.get(..split).unwrap_or_default()).into_owned();
        let content = part.get(split + 4..).unwrap_or_default();
        let name = attribute(&headers, "name").context("multipart part has no name")?;
        let value = match attribute(&headers, "filename") {
            Some(file) => upload(&file, content),
            None => typed(&name, &String::from_utf8_lossy(content)),
        };
        out.insert(name, value);
    }
    // `attach://x` points to another part. Put the file where the reference is.
    let files: Vec<(String, Value)> =
        out.iter().filter(|(_, value)| value.get("upload").is_some()).map(|(n, v)| (n.clone(), v.clone())).collect();
    for (name, file) in files {
        let reference = json!(format!("attach://{name}"));
        let mut used = false;
        for value in out.values_mut() {
            used |= replace(value, &reference, &file);
        }
        if used {
            out.remove(&name);
        }
    }
    Ok(out)
}

fn replace(value: &mut Value, from: &Value, to: &Value) -> bool {
    if value == from {
        *value = to.clone();
        return true;
    }
    let children: Vec<&mut Value> = match value {
        Value::Array(list) => list.iter_mut().collect(),
        Value::Object(map) => map.values_mut().collect(),
        _ => Vec::new(),
    };
    // Every child is visited: one file can be used twice.
    let mut used = false;
    for child in children {
        used |= replace(child, from, to);
    }
    used
}

pub fn parse(content_type: &str, query: &str, body: &[u8]) -> Result<Map<String, Value>> {
    let mut out: Map<String, Value> = url::form_urlencoded::parse(query.as_bytes())
        .map(|(name, value)| (name.to_string(), typed(&name, &value)))
        .collect();
    let fields = if let Some((_, boundary)) = content_type.split_once("boundary=") {
        multipart(body, boundary.trim_matches('"'))?
    } else if content_type.starts_with("application/x-www-form-urlencoded") {
        url::form_urlencoded::parse(body).map(|(name, value)| (name.to_string(), typed(&name, &value))).collect()
    } else if body.is_empty() {
        Map::new()
    } else {
        serde_json::from_slice(body).context("request body is not a JSON object")?
    };
    out.extend(fields.into_iter().filter(|(_, value)| !value.is_null()));
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn json_and_multipart_give_the_same_call() {
        let json =
            parse("application/json", "", br#"{"chat_id":5,"text":"5","reply_markup":{"a":1},"x":null}"#).unwrap();
        let body = "--B\r\nContent-Disposition: form-data; name=\"chat_id\"\r\n\r\n5\r\n--B\r\nContent-Disposition: form-data; name=\"text\"\r\n\r\n5\r\n--B\r\nContent-Disposition: form-data; name=\"reply_markup\"\r\n\r\n{\"a\":1}\r\n--B--\r\n";
        assert_eq!(parse("multipart/form-data; boundary=B", "", body.as_bytes()).unwrap(), json);
    }

    #[test]
    fn an_upload_becomes_its_name_size_and_hash() {
        let body = "--B\r\nContent-Disposition: form-data; name=\"video\"\r\n\r\nattach://f0\r\n--B\r\nContent-Disposition: form-data; name=\"f0\"; filename=\"a.mp4\"\r\nContent-Type: video/mp4\r\n\r\nabc\r\n--B--\r\n";
        let call = parse("multipart/form-data; boundary=B", "", body.as_bytes()).unwrap();
        assert_eq!(call.len(), 1);
        assert_eq!(call["video"]["upload"], "a.mp4");
        assert_eq!(call["video"]["bytes"], 3);
    }
}
