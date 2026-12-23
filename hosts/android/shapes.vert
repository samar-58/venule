#version 450
// One box per shape. The fragment shader works out what is inside it. See shapes.c.

layout(push_constant) uniform Pc { vec2 viewport_dp; float scale; uint flags; } pc;

layout(location = 0) in vec4 in_box; // x, y, width, height in dp
layout(location = 1) in vec4 in_p;
layout(location = 2) in vec4 in_q;
layout(location = 3) in vec4 in_c0;
layout(location = 4) in vec4 in_c1;
layout(location = 5) in vec4 in_c2;
layout(location = 6) in vec4 in_clip;
layout(location = 7) in vec4 in_clip_radii;
layout(location = 8) in uvec4 in_meta;

layout(location = 0) out vec2 v_pt;
layout(location = 1) out vec2 v_uv;
layout(location = 2) flat out vec4 v_p;
layout(location = 3) flat out vec4 v_q;
layout(location = 4) flat out vec4 v_c0;
layout(location = 5) flat out vec4 v_c1;
layout(location = 6) flat out vec4 v_c2;
layout(location = 7) flat out vec4 v_clip;
layout(location = 8) flat out vec4 v_clip_radii;
layout(location = 9) flat out uvec4 v_meta;

const vec2 k_corners[6] = vec2[6](
    vec2(0.0, 0.0), vec2(1.0, 0.0), vec2(0.0, 1.0), vec2(1.0, 0.0), vec2(1.0, 1.0), vec2(0.0, 1.0));

void main() {
    vec2 corner = k_corners[gl_VertexIndex];
    v_pt = in_box.xy + corner * in_box.zw;
    v_uv = mix(in_p.xy, in_p.zw, corner);
    v_p = in_p;
    v_q = in_q;
    v_c0 = in_c0;
    v_c1 = in_c1;
    v_c2 = in_c2;
    v_clip = in_clip;
    v_clip_radii = in_clip_radii;
    v_meta = in_meta;

    vec2 ndc = (v_pt / max(pc.viewport_dp, vec2(1.0))) * 2.0 - 1.0;
    // Bits 0..1 of pc.flags are the swapchain's rotation in quarter turns, as in the pinned quad.vert.
    uint rot = pc.flags & 3u;
    if (rot == 1u) ndc = vec2(-ndc.y, ndc.x);
    else if (rot == 2u) ndc = -ndc;
    else if (rot == 3u) ndc = vec2(ndc.y, -ndc.x);
    gl_Position = vec4(ndc, 0.0, 1.0);
}
