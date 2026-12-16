// Ink bleed · 墨迹晕染 | VideoCreator CC0-1.0 | WebGL 1 fragment shader
// Resolution in framebuffer pixels, time in seconds, progress in [0,1].
precision highp float;
uniform vec2 u_resolution;
uniform float u_time;
uniform float u_progress;
uniform sampler2D u_from;
uniform sampler2D u_to;

float hash21(vec2 p) {
    vec3 q = fract(vec3(p.xyx) * vec3(0.1039, 0.0979, 0.1121));
    q += dot(q, q.yzx + 21.31);
    return fract((q.x + q.y) * q.z);
}

float noise(vec2 p) {
    vec2 cell = floor(p);
    vec2 f = fract(p);
    f = f * f * (3.0 - 2.0 * f);
    float a = mix(hash21(cell), hash21(cell + vec2(1.0, 0.0)), f.x);
    float b = mix(hash21(cell + vec2(0.0, 1.0)), hash21(cell + vec2(1.0)), f.x);
    return mix(a, b, f.y);
}
void main() {
    vec2 uv = gl_FragCoord.xy / u_resolution;
    // Preserve unmodified source and target, including alpha, at cut points.
    if (u_progress <= 0.0) { gl_FragColor = texture2D(u_from, uv); return; }
    if (u_progress >= 1.0) { gl_FragColor = texture2D(u_to, uv); return; }

    vec2 p = (uv - 0.5) * u_resolution / length(u_resolution);
    float edge = noise(p * 9.0) * 0.119 + noise(p * 37.0) * 0.034 + noise(p * 175.0) * 0.008;
    float radius = 0.70 * u_progress - 0.018;
    float mask = smoothstep(-0.013,0.013,radius - length(p) - edge);
    gl_FragColor = mix(texture2D(u_from,uv),texture2D(u_to,uv),mask);
}
