// Chromatic hit · 节拍色散重击 | VideoCreator CC0-1.0 | WebGL 1 fragment shader
// Resolution in framebuffer pixels, time in seconds, progress in [0,1], beat energy in [0,1].
precision highp float;
uniform vec2 u_resolution;
uniform float u_time;
uniform float u_progress;
uniform float u_beatEnergy;

void main() {
    vec2 uv = gl_FragCoord.xy / u_resolution;
    vec2 p = uv - 0.5;
    p.x *= u_resolution.x / max(u_resolution.y, 1.0);
    float r = length(p);
    float ringPos = 0.22 + 0.55 * fract(u_time * 0.6 + u_progress * 0.4);
    float ringR = exp(-abs(r - ringPos - 0.018 * u_beatEnergy) * 26.0);
    float ringG = exp(-abs(r - ringPos) * 28.0);
    float ringB = exp(-abs(r - ringPos + 0.018 * u_beatEnergy) * 26.0);
    float edge = smoothstep(0.32, 0.98, r);
    vec3 color = vec3(ringR * 1.0, ringG * 0.88, ringB * 1.0) * (0.28 + 0.85 * u_beatEnergy);
    color += vec3(0.95 * edge * 0.35, 0.08 * edge, 0.98 * edge * 0.42) * u_beatEnergy;
    float alpha = clamp((ringR + ringG + ringB) * 0.28 + edge * u_beatEnergy * 0.45, 0.0, 0.85);
    gl_FragColor = vec4(clamp(color, 0.0, 1.0), alpha);
}
