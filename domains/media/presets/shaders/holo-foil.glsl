// Diffracted foil · 全息彩虹 | VideoCreator CC0-1.0 | WebGL 1 fragment shader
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

    float t = 0.3 * u_time;
    float crease = sin(p.x * 8.0 + sin(p.y * 4.1 + t)) + cos(p.y * 5.7 - t);
    float phase = 5.8 * p.y + 2.3 * p.x + 2.2 * crease + t;
    vec3 spectrum = 0.5 + 0.5 * cos(phase + vec3(0.0,2.09,4.18));
    float glint = pow(0.5 + 0.5 * sin(phase * 1.7), 11.0);
    float grain = hash21(gl_FragCoord.xy) - 0.5;
    vec3 color = mix(vec3(0.38,0.42,0.62), spectrum, 0.44);
    gl_FragColor = vec4(color + 0.31 * glint + 0.072 * grain + 0.1, 1.0);
}
