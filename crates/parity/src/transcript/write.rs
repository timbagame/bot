//! Writes JSON so that people can read it and `git diff` shows one change per line.

use serde_json::Value;

const WIDTH: usize = 118;

/// JSON text where everything that fits stays on one line.
pub fn render(value: &Value) -> String {
    let mut out = String::new();
    block(value, 0, 0, false, &mut out);
    out.push('\n');
    out
}

fn one_line(value: &Value) -> String {
    match value {
        Value::Array(list) if !list.is_empty() => {
            format!("[{}]", list.iter().map(one_line).collect::<Vec<_>>().join(", "))
        }
        Value::Object(map) if !map.is_empty() => {
            let fields = map.iter().map(|(key, value)| format!("{}: {}", Value::from(key.as_str()), one_line(value)));
            format!("{{ {} }}", fields.collect::<Vec<_>>().join(", "))
        }
        other => other.to_string(),
    }
}

fn block(value: &Value, indent: usize, used: usize, in_list: bool, out: &mut String) {
    let line = one_line(value);
    let inside = " ".repeat(indent + 2);
    match value {
        // A text keeps one line per line. Lists in lists are rows of buttons, not texts.
        Value::Array(list)
            if used + line.len() > WIDTH || !in_list && list.len() > 1 && list.iter().all(Value::is_string) =>
        {
            out.push_str("[\n");
            for (index, item) in list.iter().enumerate() {
                out.push_str(&inside);
                block(item, indent + 2, indent + 3, true, out);
                out.push_str(if index + 1 < list.len() { ",\n" } else { "\n" });
            }
            out.push_str(&" ".repeat(indent));
            out.push(']');
        }
        Value::Object(map) if !map.is_empty() && used + line.len() > WIDTH => {
            out.push_str("{\n");
            for (index, (key, item)) in map.iter().enumerate() {
                let key = Value::from(key.as_str()).to_string();
                out.push_str(&format!("{inside}{key}: "));
                block(item, indent + 2, indent + key.len() + 5, false, out);
                out.push_str(if index + 1 < map.len() { ",\n" } else { "\n" });
            }
            out.push_str(&" ".repeat(indent));
            out.push('}');
        }
        _ => out.push_str(&line),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn output_is_valid_json_and_short_values_stay_on_one_line() {
        let value =
            json!({ "a": [1, 2], "text": ["x".repeat(80), "y".repeat(80)], "empty": {}, "deep": { "k": "\"q\"" } });
        let text = render(&value);
        assert_eq!(serde_json::from_str::<Value>(&text).unwrap(), value);
        assert!(text.contains("\"a\": [1, 2],\n"));
        assert_eq!(text.lines().count(), 9);
    }
}
