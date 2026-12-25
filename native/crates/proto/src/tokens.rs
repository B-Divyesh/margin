//! tokens.rs - the design tokens (design/tokens.json) that the window's own elements use.
//!
//! The outline, the find bar, the ask bar, the versions and the status line are drawn by gpui
//! (margin-reader, margin-shell), not by the page, so they take their lengths, type and colours from here. The values
//! are copied as constants; the unit test below reads design/tokens.json and fails when one of
//! them differs from it. Lengths are logical px.

/// space - the spacing scale (tokens "space")
pub const S1: f32 = 4.0;
pub const S2: f32 = 8.0;
pub const S3: f32 = 12.0;
pub const S4: f32 = 16.0;
pub const S6: f32 = 24.0;
pub const S8: f32 = 32.0;

/// size - heights of controls and rows (tokens "size")
pub const H_SM: f32 = 24.0;
pub const H_MD: f32 = 28.0;
pub const H_LG: f32 = 32.0;
pub const H_BOX: f32 = 36.0;
pub const H_BAR: f32 = 40.0;

/// radius (tokens "radius")
pub const R_SM: f32 = 4.0;
pub const R_LG: f32 = 8.0;

/// line - widths of lines (tokens "line")
pub const L_HAIR: f32 = 1.0;
pub const L_RULE: f32 = 2.0;

/// width - fixed widths of panels and sheets (tokens "width")
pub const W_SIDE_MIN: f32 = 280.0;
pub const W_PAGE: f32 = 640.0;
pub const W_MENU: f32 = 288.0;
pub const W_SHEET: f32 = 960.0;
pub const W_ASK: f32 = 960.0;

/// Type - one style of the type scale: [face, size, line height, weight] in tokens "type".
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Type {
    pub size: f32,
    pub line: f32,
    pub weight: f32,
}

/// the interface face (tokens font.ui: Margin Sans, from IBM Plex Sans; fonts.rs bundles it
/// under its own name)
pub const UI_FACE: &str = "IBM Plex Sans";
/// the reading face (tokens font.read: Margin Serif, from Source Serif 4)
pub const READ_FACE: &str = "Source Serif 4";

pub const T_CAP: Type = Type { size: 11.0, line: 16.0, weight: 600.0 };
pub const T_META: Type = Type { size: 12.0, line: 16.0, weight: 400.0 };
pub const T_UI: Type = Type { size: 13.0, line: 20.0, weight: 400.0 };
pub const T_STRONG: Type = Type { size: 13.0, line: 20.0, weight: 600.0 };
pub const T_INPUT: Type = Type { size: 15.0, line: 24.0, weight: 400.0 };
pub const T_CAPTION: Type = Type { size: 15.0, line: 24.0, weight: 400.0 };

/// Colors - the colours of one scheme (tokens color.light, color.dark), 0xRRGGBB; the two
/// shades are black at an opacity.
#[derive(Debug)]
pub struct Colors {
    pub chrome: u32,
    pub raised: u32,
    pub hover: u32,
    pub press: u32,
    pub rule: u32,
    pub ink: u32,
    pub ink2: u32,
    pub accent: u32,
    pub mark: u32,
    pub ins: u32,
    pub del: u32,
    pub shade1: f32,
    pub shade2: f32,
}

pub const LIGHT: Colors = Colors {
    chrome: 0xf6f6f3,
    raised: 0xffffff,
    hover: 0xeeedea,
    press: 0xe4e3df,
    rule: 0xdfdeda,
    ink: 0x1e1d1a,
    ink2: 0x5c5b56,
    accent: 0x733ab9,
    mark: 0x82807b,
    ins: 0xd1f9d8,
    del: 0xffe2de,
    shade1: 0.06,
    shade2: 0.12,
};

pub const DARK: Colors = Colors {
    chrome: 0x171719,
    raised: 0x202023,
    hover: 0x27272b,
    press: 0x303034,
    rule: 0x2d2d31,
    ink: 0xe7e6e3,
    ink2: 0xb6b4b0,
    accent: 0xc3a5f9,
    mark: 0x81807c,
    ins: 0x163f21,
    del: 0x542523,
    shade1: 0.4,
    shade2: 0.5,
};

pub fn colors(dark: bool) -> &'static Colors {
    if dark { &DARK } else { &LIGHT }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    fn tokens() -> Value {
        serde_json::from_str(include_str!("../../../../design/tokens.json")).expect("design/tokens.json parses")
    }

    fn num(v: &Value, path: &[&str]) -> f32 {
        let mut x = v;
        for p in path {
            x = &x[*p];
        }
        x.as_f64().unwrap_or_else(|| panic!("{path:?} is not a number")) as f32
    }

    fn hex(v: &Value, scheme: &str, name: &str) -> u32 {
        let s = v["color"][scheme][name].as_str().unwrap_or_else(|| panic!("color.{scheme}.{name}"));
        u32::from_str_radix(s.trim_start_matches('#'), 16).unwrap_or_else(|_| panic!("color.{scheme}.{name} = {s}"))
    }

    /// black at an opacity, written "rgb(0 0 0 / .3)"
    fn shade(v: &Value, scheme: &str, name: &str) -> f32 {
        let s = v["color"][scheme][name].as_str().unwrap();
        assert!(s.starts_with("rgb(0 0 0 / "), "color.{scheme}.{name} = {s}");
        s.trim_start_matches("rgb(0 0 0 / ").trim_end_matches(')').parse().unwrap()
    }

    #[test]
    fn lengths_match_design_tokens() {
        let t = tokens();
        for (k, v) in [("1", S1), ("2", S2), ("3", S3), ("4", S4), ("6", S6), ("8", S8)] {
            assert_eq!(num(&t, &["space", k]), v, "space.{k}");
        }
        for (k, v) in [("sm", H_SM), ("md", H_MD), ("lg", H_LG), ("box", H_BOX), ("bar", H_BAR)] {
            assert_eq!(num(&t, &["size", k]), v, "size.{k}");
        }
        for (k, v) in [("sm", R_SM), ("lg", R_LG)] {
            assert_eq!(num(&t, &["radius", k]), v, "radius.{k}");
        }
        for (k, v) in [("hair", L_HAIR), ("rule", L_RULE)] {
            assert_eq!(num(&t, &["line", k]), v, "line.{k}");
        }
        for (k, v) in [("side-min", W_SIDE_MIN), ("page", W_PAGE), ("menu", W_MENU), ("sheet", W_SHEET), ("ask", W_ASK)] {
            assert_eq!(num(&t, &["width", k]), v, "width.{k}");
        }
    }

    #[test]
    fn type_matches_design_tokens() {
        let t = tokens();
        for (k, face, ty) in [("cap", "ui", T_CAP), ("meta", "ui", T_META), ("ui", "ui", T_UI), ("strong", "ui", T_STRONG), ("input", "ui", T_INPUT), ("caption", "read", T_CAPTION)] {
            let a = &t["type"][k];
            assert_eq!(a[0].as_str(), Some(face), "type.{k} face");
            assert_eq!(Type { size: a[1].as_f64().unwrap() as f32, line: a[2].as_f64().unwrap() as f32, weight: a[3].as_f64().unwrap() as f32 }, ty, "type.{k}");
        }
        assert!(t["font"]["ui"]["from"].as_str().unwrap().starts_with(UI_FACE), "font.ui is {UI_FACE}");
        assert!(t["font"]["read"]["from"].as_str().unwrap().starts_with(READ_FACE), "font.read is {READ_FACE}");
    }

    #[test]
    fn colours_match_design_tokens() {
        let t = tokens();
        for (scheme, c) in [("light", &LIGHT), ("dark", &DARK)] {
            for (k, v) in [
                ("chrome", c.chrome),
                ("raised", c.raised),
                ("hover", c.hover),
                ("press", c.press),
                ("rule", c.rule),
                ("ink", c.ink),
                ("ink2", c.ink2),
                ("accent", c.accent),
                ("mark", c.mark),
                ("ins", c.ins),
                ("del", c.del),
            ] {
                assert_eq!(hex(&t, scheme, k), v, "color.{scheme}.{k}");
            }
            assert_eq!(shade(&t, scheme, "shade-1"), c.shade1, "color.{scheme}.shade-1");
            assert_eq!(shade(&t, scheme, "shade-2"), c.shade2, "color.{scheme}.shade-2");
        }
    }
}
