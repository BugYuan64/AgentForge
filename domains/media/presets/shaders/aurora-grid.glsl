// Aurora field · 极光网格 | VideoCreator CC0-1.0 | WebGL 1 fragment shader
// Resolution in framebuffer pixels, time in seconds, progress in [0,1].
precision highp float;
uniform vec2 u_resolution;
uniform float u_time;
uniform float u_progress;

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
    vec2 p = (uv - 0.5) * u_resolution / u_resolution.y;

    vec3 color = vec3(0.012, 0.023, 0.076);
    for (int i = 0; i < 3; ++i) {
        float layer = float(i);
        float x = p.x + 0.11 * layer;
        float phase = x * 3.3 + u_time * 0.55;
        float bend = 0.08 * sin(phase) + 0.10 * cos(phase * 1.8 + layer);
        float d = p.y - bend + 0.06 - 0.092 * layer;
        float curtain = exp(-max(d, 0.0) * 6.0 - max(-d, 0.0) * 45.0);
        float rays = noise(vec2(78.0 * x + d * 12.0, u_time * 0.75));
        vec3 tint = mix(vec3(0.14, 0.39, 0.95), vec3(0.08, 1.0, 0.59), layer / 2.0);
        color += curtain * tint * (0.18 + 0.34 * rays);
    }
    vec2 line = abs(fract(p * 18.0) - 0.5);
    color += vec3(0.045, 0.09, 0.12) * (1.0 - smoothstep(0.0, 24.0/u_resolution.y, min(line.x, line.y)));
    gl_FragColor = vec4(color, 1.0);
}
