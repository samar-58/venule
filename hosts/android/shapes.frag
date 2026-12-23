#version 450
// Triangles, strokes, images and icons, ported from tri_fs, stroke_fs, image_fs and icon_fs in the
// pinned ui package's mac/shaders.metal.inc so both platforms draw the same thing. Output is linear
// and premultiplied.

layout(push_constant) uniform Pc { vec2 viewport_dp; float scale; uint flags; } pc;
layout(set = 0, binding = 0) uniform sampler2D tex;

layout(location = 0) in vec2 v_pt;
layout(location = 1) in vec2 v_uv;
layout(location = 2) flat in vec4 v_p;
layout(location = 3) flat in vec4 v_q;
layout(location = 4) flat in vec4 v_c0;
layout(location = 5) flat in vec4 v_c1;
layout(location = 6) flat in vec4 v_c2;
layout(location = 7) flat in vec4 v_clip;
layout(location = 8) flat in vec4 v_clip_radii;
layout(location = 9) flat in uvec4 v_meta;

layout(location = 0) out vec4 out_color;

const uint TRIANGLE = 0u;
const uint STROKE = 1u;
const uint PICTURE = 2u; // Texture color times c0.
const uint MASK = 3u;    // c0 where the texture is opaque.

const float TAU = 6.2831853;

float clip_coverage(vec2 pt, float aa) {
    vec4 c = v_clip, r = v_clip_radii;
    if (all(equal(c, vec4(0.0)))) return 1.0;
    vec2 lo = c.xy, hi = c.xy + c.zw;
    if (!(c.z > 0.0 && c.w > 0.0) || any(lessThan(pt, lo)) || any(greaterThan(pt, hi))) return 0.0;
    if (max(max(r.x, r.y), max(r.z, r.w)) <= 0.01) return 1.0;
    vec2 box = max(lo - pt, pt - hi);
    float d = min(max(box.x, box.y), 0.0);
    if (pt.x < lo.x + r.x && pt.y < lo.y + r.x) d = max(d, length(pt - vec2(lo.x + r.x, lo.y + r.x)) - r.x);
    if (pt.x > hi.x - r.y && pt.y < lo.y + r.y) d = max(d, length(pt - vec2(hi.x - r.y, lo.y + r.y)) - r.y);
    if (pt.x > hi.x - r.z && pt.y > hi.y - r.z) d = max(d, length(pt - vec2(hi.x - r.z, hi.y - r.z)) - r.z);
    if (pt.x < lo.x + r.w && pt.y > hi.y - r.w) d = max(d, length(pt - vec2(lo.x + r.w, hi.y - r.w)) - r.w);
    return clamp(0.5 - d / (2.0 * aa), 0.0, 1.0);
}

float cross2(vec2 a, vec2 b) { return a.x * b.y - a.y * b.x; }

// Edges shared by two triangles are marked sharp, so exactly one of the two covers each pixel.
float edge_coverage(float d, vec2 edge, bool sharp, float aa) {
    if (!sharp) return clamp(0.5 + d / (2.0 * aa), 0.0, 1.0);
    bool top_left = edge.y < 0.0 || (edge.y == 0.0 && edge.x > 0.0);
    return (d > 0.0 || (d == 0.0 && top_left)) ? 1.0 : 0.0;
}

vec4 triangle(vec2 pt) {
    vec2 a = v_p.xy, b = v_p.zw, c = v_q.xy;
    vec2 e0 = b - a, e1 = c - b, e2 = a - c;
    float area = cross2(e0, c - a);
    if (abs(area) < 1e-5) discard;
    float turn = area >= 0.0 ? 1.0 : -1.0;
    float aa = 0.5 / max(pc.scale, 1.0);
    uint sharp = v_meta.y;
    float c0 = edge_coverage(turn * cross2(e0, pt - a) / max(length(e0), 1e-5), e0 * turn, (sharp & 8u) != 0u, aa);
    float c1 = edge_coverage(turn * cross2(e1, pt - b) / max(length(e1), 1e-5), e1 * turn, (sharp & 16u) != 0u, aa);
    float c2 = edge_coverage(turn * cross2(e2, pt - c) / max(length(e2), 1e-5), e2 * turn, (sharp & 32u) != 0u, aa);
    float wa = cross2(e1, pt - b) / area, wc = cross2(e0, pt - a) / area;
    vec3 w = max(vec3(wa, 1.0 - wa - wc, wc), vec3(0.0));
    w /= max(w.x + w.y + w.z, 1e-6);
    return (v_c0 * w.x + v_c1 * w.y + v_c2 * w.z) * min(c0, min(c1, c2));
}

vec2 bezier_at(vec2 p0, vec2 p1, vec2 p2, float t) {
    float m = 1.0 - t;
    return m * m * p0 + 2.0 * m * t * p1 + t * t * p2;
}

// The t on a quadratic Bezier nearest p, by five Newton steps from the midpoint.
float bezier_nearest(vec2 p, vec2 p0, vec2 p1, vec2 p2) {
    float t = 0.5;
    for (int i = 0; i < 5; i++) {
        vec2 d = 2.0 * (1.0 - t) * (p1 - p0) + 2.0 * t * (p2 - p1);
        t = clamp(t - dot(bezier_at(p0, p1, p2, t) - p, d) / (dot(d, d) + 1e-5), 0.0, 1.0);
    }
    return t;
}

float speed_integral(float u, float d2, float eps) {
    float r = sqrt(u * u + d2);
    float l = d2 > eps ? d2 * sign(u) * log(max((abs(u) + r) / sqrt(d2), 1.0)) : 0.0;
    return 0.5 * (u * r + l);
}

// Half the arc length from 0 to t, where a = p1 - p0 and b = p0 - 2 p1 + p2.
float bezier_length(vec2 a, vec2 b, float t) {
    float c2 = dot(a, a), a2 = dot(b, b);
    if (a2 <= 1e-4 * c2) return t * length(a + (0.5 * t) * b);
    float sa = sqrt(a2);
    float u0 = dot(a, b) / sa;
    float d2 = max(c2 - u0 * u0, 0.0);
    float eps = 1e-10 * max(c2, a2);
    return max((speed_integral(u0 + sa * t, d2, eps) - speed_integral(u0, d2, eps)) / sa, 0.0);
}

// The t at which `target` of the arc length has passed.
float bezier_t_at(vec2 a, vec2 b, float total, float target) {
    if (target <= 0.0 || target >= 1.0 || total <= 1e-6) return target;
    float goal = target * total, lo = 0.0, hi = 1.0, t = target;
    for (int i = 0; i < 6; i++) {
        float err = bezier_length(a, b, t) - goal;
        if (abs(err) <= 1e-5 * total) return t;
        if (err < 0.0) lo = t; else hi = t;
        float speed = length(a + t * b);
        float next = speed > 1e-5 ? t - err / speed : 0.5 * (lo + hi);
        t = (next > lo && next < hi) ? next : 0.5 * (lo + hi);
    }
    return t;
}

vec4 stroke(vec2 p) {
    vec2 p0 = v_p.xy, p1 = v_p.zw, p2 = v_q.xy;
    float half_width = v_q.z, len = v_q.w;
    float from = v_c1.x, to = v_c1.y, feather = v_c1.z, period = v_c1.w; // Visible part, 0 to 1.
    uint flags = v_meta.z;
    bool arc = v_meta.w == 2u, round_caps = (flags & 1u) != 0u;
    bool dashed = (flags & 16u) != 0u && period > 0.01;
    float aa = 0.75 / max(pc.scale, 1.0);

    float radius = v_q.x, start = v_p.z, sweep = v_p.w - v_p.z; // Only for arcs, centered on p0.
    vec2 a = p1 - p0, b = p0 - 2.0 * p1 + p2;
    float total = 0.0, d, t, raw;
    if (arc) {
        vec2 v = p - p0;
        d = abs(length(v) - radius);
        float turn = dot(v, v) < 1e-12 ? 0.0 : atan(v.y, v.x) - start;
        turn -= TAU * trunc(turn / TAU);
        if (sweep >= 0.0 && turn < 0.0) turn += TAU;
        else if (sweep < 0.0 && turn > 0.0) turn -= TAU;
        t = raw = sweep == 0.0 ? 0.0 : turn / sweep;
    } else {
        t = raw = bezier_nearest(p, p0, p1, p2);
        d = length(p - bezier_at(p0, p1, p2, t));
        if ((from > 0.0 || to < 1.0 || feather > 0.01 || dashed) && dot(b, b) > 1e-4 * dot(a, a)) {
            total = bezier_length(a, b, 1.0);
            if (total > 1e-6) t = clamp(bezier_length(a, b, raw) / total, 0.0, 1.0);
        }
    }

    if (round_caps) {
        vec2 end0, end1;
        if (arc) {
            float a0 = start + sweep * from, a1 = start + sweep * to;
            end0 = p0 + radius * vec2(cos(a0), sin(a0));
            end1 = p0 + radius * vec2(cos(a1), sin(a1));
        } else {
            end0 = bezier_at(p0, p1, p2, total > 1e-6 ? bezier_t_at(a, b, total, from) : from);
            end1 = bezier_at(p0, p1, p2, total > 1e-6 ? bezier_t_at(a, b, total, to) : to);
        }
        float d0 = length(p - end0), d1 = length(p - end1);
        if (t < from || t > to) {
            d = min(d0, d1);
            t = d0 <= d1 ? from : to;
        } else {
            d = min(d, min(d0, d1));
        }
    } else {
        if (t < from || t > to) discard;
        if (!arc) { // Cut straight across the ends.
            vec2 out0 = dot(a, a) < 1e-8 ? p2 - p0 : a;
            vec2 out1 = dot(p2 - p1, p2 - p1) < 1e-8 ? p2 - p0 : p2 - p1;
            if (from <= 0.0 && raw <= 0.0 && dot(p - p0, out0) < 0.0) discard;
            if (to >= 1.0 && raw >= 1.0 && dot(p - p2, out1) > 0.0) discard;
        }
    }

    float coverage = clamp((half_width + 0.5 * aa - d) / max(aa, 1e-4), 0.0, 1.0);
    if (feather > 0.01) {
        float fade = clamp((t - from) * max(len * pc.scale, 1e-3) / feather, 0.0, 1.0);
        coverage *= fade * fade;
    }
    if (dashed && fract(t * len / period) > float(v_meta.y) / 255.0) discard;
    return v_c0 * coverage;
}

void main() {
    // Sampled before any branch or discard, where derivatives are defined.
    vec4 texel = texture(tex, v_uv);
    float clip = clip_coverage(v_pt, 0.5 / max(pc.scale, 1.0));
    if (clip <= 0.0005) discard;
    vec4 color;
    if (v_meta.x == TRIANGLE) color = triangle(v_pt);
    else if (v_meta.x == STROKE) color = stroke(v_pt);
    else if (v_meta.x == PICTURE) color = vec4(texel.rgb * texel.a, texel.a) * v_c0;
    else color = v_c0 * texel.a;
    color *= clip;
    if (color.a <= 0.0005) discard;
    out_color = color;
}
