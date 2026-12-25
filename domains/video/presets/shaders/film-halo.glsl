// Halation · 胶片颗粒光晕 | VideoCreator CC0-1.0 | WebGL 1 fragment shader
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
void main() {
    vec2 uv = gl_FragCoord.xy / u_resolution;
    vec2 p = (uv - 0.5) * u_resolution / u_resolution.y;

    float tick = floor(u_time * 24.0);
    float grain = hash21(gl_FragCoord.xy + tick * 17.0) - 0.5;
    float center = 0.86 + 0.23 * sin(0.8 * u_time);
    vec2 delta = (uv - vec2(center,0.68 + 0.22 * cos(u_time))) * vec2(1.3,0.7);
    float glow = exp(-5.5 * length(delta));
    float rim = exp(-26.0 * abs(length(delta) - 0.48));
    float leak = exp(-16.0 * uv.x) * (0.6 + 0.3 * sin(u_time * 1.71));
    vec3 color = vec3(0.12,0.077,0.07) + vec3(1.6,0.58,0.13) * (glow+leak);
    color += vec3(0.26,0.065,0.007) * rim + 0.094 * grain;
    gl_FragColor = vec4(color * (1.0 - 0.14 * dot(p,p)),1.0);
}
