// Silk wave · 流体渐变 | VideoCreator CC0-1.0 | WebGL 1 fragment shader
// Resolution in framebuffer pixels, time in seconds, progress in [0,1].
precision highp float;
uniform vec2 u_resolution;
uniform float u_time;
uniform float u_progress;

void main() {
    vec2 uv = gl_FragCoord.xy / u_resolution;
    vec2 p = (uv - 0.5) * u_resolution / u_resolution.y;

    vec2 q = p * 2.5;
    for (int i = 1; i <= 5; ++i) {
        float freq = float(i);
        q = q + 0.46 / freq * vec2(
            sin(q.y * freq + u_time * 0.45 + freq),
            cos(q.x * freq - u_time * 0.29));
    }
    float wave = sin(q.x + 2.6 * q.y);
    vec3 blush = mix(vec3(0.19,0.08,0.33), vec3(0.91,0.30,0.28), 0.5 + 0.5 * wave);
    float rim = exp(-abs(sin(q.y * 2.2 - q.x)) * 5.0);
    gl_FragColor = vec4(mix(blush, vec3(1.0,0.89,0.58), 0.65 * rim), 1.0);
}
