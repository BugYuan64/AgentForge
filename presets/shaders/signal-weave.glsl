// Interlace · 信号编织 | VideoCreator CC0-1.0 | WebGL 1 fragment shader
// Resolution in framebuffer pixels, time in seconds, progress in [0,1].
precision highp float;
uniform vec2 u_resolution;
uniform float u_time;
uniform float u_progress;

void main() {
    vec2 uv = gl_FragCoord.xy / u_resolution;
    vec2 p = (uv - 0.5) * u_resolution / u_resolution.y;

    vec3 color = vec3(0.012,0.045,0.059);
    for (int i = 0; i < 21; ++i) {
        float stepIndex = float(i) * 0.05;
        float phase = p.x * 8.0 + u_time * 1.4 + 2.7 * stepIndex;
        float wave = 0.21 * sin(phase) * cos(phase * 0.39 + stepIndex) + 0.31 * (stepIndex - 0.5);
        float d = abs(wave - p.y);
        vec3 tint = mix(vec3(0.01,0.91,0.74),vec3(0.98,0.78,0.24),stepIndex);
        color += tint * (0.45 * exp(-d * u_resolution.y * 0.55) + 0.048 * exp(-d * 25.0));
    }
    gl_FragColor = vec4(color,1.0);
}
