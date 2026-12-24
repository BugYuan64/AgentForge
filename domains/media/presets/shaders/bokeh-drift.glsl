// Bokeh drift · 景深散景光斑 | VideoCreator CC0-1.0 | WebGL 1 fragment shader
// Resolution in framebuffer pixels, time in seconds, progress in [0,1], beat energy in [0,1].
precision highp float;
uniform vec2 u_resolution;
uniform float u_time;
uniform float u_progress;
uniform float u_beatEnergy;

float hash21(vec2 p) {
    vec3 q = fract(vec3(p.xyx) * vec3(0.1031, 0.1030, 0.0973));
    q += dot(q, q.yzx + 33.33);
    return fract((q.x + q.y) * q.z);
}

void main() {
    vec2 uv = gl_FragCoord.xy / u_resolution;
    float aspect = u_resolution.x / max(u_resolution.y, 1.0);
    vec3 color = vec3(0.0);
    for (int i = 0; i < 10; ++i) {
        float fi = float(i);
        float seed = hash21(vec2(fi * 1.7, fi * 3.1));
        vec2 center = vec2(
            fract(seed * 2.13 + u_time * (0.02 + 0.015 * seed)),
            fract(hash21(vec2(fi, 9.2)) + u_time * (0.03 + 0.02 * (1.0 - seed)))
        );
        vec2 diff = uv - center;
        diff.x *= aspect;
        float radius = 0.045 + 0.055 * hash21(vec2(fi, 4.7)) + 0.014 * u_beatEnergy;
        float d = length(diff);
        float disc = smoothstep(radius, radius * 0.62, d) * (0.72 + 0.28 * smoothstep(radius * 0.45, radius * 0.88, d));
        vec3 tint = mix(vec3(1.0, 0.84, 0.46), vec3(0.45, 0.82, 1.0), hash21(vec2(fi, 14.3)));
        color += tint * disc * (0.16 + 0.18 * u_beatEnergy);
    }
    gl_FragColor = vec4(clamp(color, 0.0, 1.0), clamp(length(color) * 0.8, 0.0, 0.82));
}
