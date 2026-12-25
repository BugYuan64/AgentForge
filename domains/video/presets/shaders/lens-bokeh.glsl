// Night aperture · 焦外光斑 | VideoCreator CC0-1.0 | WebGL 1 fragment shader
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

    vec3 color = vec3(0.018,0.026,0.08) + vec3(0.09,0.11,0.19) * (1.0-uv.y);
    for (int i = 0; i < 24; ++i) {
        float seed = float(i);
        float id = hash21(vec2(seed,2.0));
        float radius = mix(0.018, 0.12, id);
        vec2 origin = vec2(hash21(vec2(seed,4.0)), hash21(vec2(seed,7.0))) - 0.5;
        vec2 point = origin * vec2(1.9,1.0) + 0.092 * sin(vec2(1.4,0.8) * u_time + seed);
        float d = length(p - point) / radius;
        float disk = (1.0 - smoothstep(0.73,1.17,d)) * 0.34 + 0.19 * exp(-8.0 * abs(d - 0.9));
        vec3 light = mix(vec3(0.12,0.61,1.0), vec3(1.0,0.45,0.13),step(0.47,id));
        color += disk * light;
    }
    gl_FragColor = vec4(color,1.0);
}
