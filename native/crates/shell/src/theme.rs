//! theme.rs - the colours, shadow and type styles of the window's own elements, from the
//! design tokens (margin-proto tokens.rs, design/tokens.json).
use gpui::{BoxShadow, FontWeight, Hsla, Styled, point, px, rgb};
use margin_proto::tokens as tok;

/// Theme - the colours of the window's own elements: design/tokens.json for the interface,
/// and the page's default ground where no strip is drawn.
pub struct Theme {
    /// the ground of a page without colours of its own (margin-doc engine.rs paints the same)
    pub bg: Hsla,
    pub chrome: Hsla,
    pub raised: Hsla,
    pub hover: Hsla,
    pub press: Hsla,
    pub rule: Hsla,
    pub ink: Hsla,
    pub ink2: Hsla,
    pub accent: Hsla,
    pub mark: Hsla,
    pub shade1: Hsla,
    pub shade2: Hsla,
}

pub fn theme(dark: bool) -> Theme {
    let c = tok::colors(dark);
    let h = |v: u32| -> Hsla { rgb(v).into() };
    let black = |a: f32| -> Hsla { gpui::Rgba { r: 0.0, g: 0.0, b: 0.0, a }.into() };
    Theme {
        bg: h(if dark { 0x121212 } else { 0xffffff }),
        chrome: h(c.chrome),
        raised: h(c.raised),
        hover: h(c.hover),
        press: h(c.press),
        rule: h(c.rule),
        ink: h(c.ink),
        ink2: h(c.ink2),
        accent: h(c.accent),
        mark: h(c.mark),
        shade1: black(c.shade1),
        shade2: black(c.shade2),
    }
}

/// raised() - the shadow of a panel above the page (tokens shadow.raised:
/// 0 1px 2px shade-1, 0 8px 24px shade-2).
pub fn raised(t: &Theme) -> Vec<BoxShadow> {
    let s = |y: f32, blur: f32, color: Hsla| BoxShadow { color, offset: point(px(0.0), px(y)), blur_radius: px(blur), spread_radius: px(0.0), inset: false };
    vec![s(1.0, 2.0, t.shade1), s(tok::S2, tok::S6, t.shade2)]
}

/// ty() - set @d in the type style @t of the interface face (tokens type).
pub fn ty<E: Styled>(d: E, t: tok::Type) -> E {
    d.font_family(tok::UI_FACE).text_size(px(t.size)).line_height(px(t.line)).font_weight(FontWeight(t.weight))
}
