// Light leak warm · 暖色胶片漏光 | VideoCreator CC0-1.0 | WebGL 1 fragment shader
// Resolution in framebuffer pixels, time in seconds, progress in [0,1], beat energy in [0,1].
precision highp float;
uniform vec2 u_resolution;
uniform float u_time;
uniform float u_progress;
uniform float u_beatEnergy;

void main() {
    vec2 uv = gl_FragCoord.xy / u_resolution;
    float sweep = 0.5 + 0.45 * sin(u_time * 0.72 + u_progress * 3.14159);
    float d1 = length((uv - vec2(sweep, 0.28 + 0.15 * cos(u_time * 0.5))) * vec2(1.0, 1.4));
    float d2 = length((uv - vec2(1.0 - sweep * 0.85, 0.78)) * vec2(1.15, 1.25));
    float pulse = 0.65 + 0.75 * u_beatEnergy;
    vec3 warm = vec3(1.0, 0.46, 0.14) * exp(-d1 * 3.2) * 0.78;
    vec3 gold = vec3(1.0, 0.82, 0.36) * exp(-d2 * 3.8) * 0.52;
    vec3 magenta = vec3(0.92, 0.18, 0.44) * exp(-length(uv - vec2(0.12, 0.52 + 0.2 * sin(u_time * 0.9))) * 4.5) * 0.38;
    vec3 color = (warm + gold + magenta) * pulse;
    gl_FragColor = vec4(clamp(color, 0.0, 1.0), clamp(length(color) * 0.85, 0.0, 0.92));
}
