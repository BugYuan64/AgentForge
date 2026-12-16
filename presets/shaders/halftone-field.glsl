// Offset dots · 点阵噪声 | VideoCreator CC0-1.0 | WebGL 1 fragment shader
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

    vec2 point = mat2(0.866,0.5,-0.5,0.866) * p * 48.0;
    vec2 cell = floor(point);
    float value = noise(cell * 0.037 + vec2(0.0,u_time * 0.24));
    float radius = 0.07 + 0.41 * value;
    float size = 36.0 / u_resolution.y;
    float dotMask = 1.0 - smoothstep(radius - size, radius + size, length(fract(point) - 0.5));
    vec3 ink = mix(vec3(0.035,0.14,0.32),vec3(0.91,0.19,0.10), smoothstep(0.47,0.53,value));
    gl_FragColor = vec4(mix(vec3(0.98,0.93,0.82),ink,dotMask),1.0);
}
