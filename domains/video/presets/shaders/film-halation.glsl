// Film halation · 胶片红晕光感 | VideoCreator CC0-1.0 | WebGL 1 fragment shader
// Resolution in framebuffer pixels, time in seconds, progress in [0,1], beat energy in [0,1].
precision highp float;
uniform vec2 u_resolution;
uniform float u_time;
uniform float u_progress;
uniform float u_beatEnergy;

void main() {
    vec2 uv = gl_FragCoord.xy / u_resolution;
    float breathe = 0.82 + 0.18 * sin(u_time * 1.4) + 0.35 * u_beatEnergy;
    float topGlow = exp(-pow(uv.y - 0.95, 2.0) * 14.0) * exp(-pow(uv.x - 0.5, 2.0) * 2.2);
    float sideLeft = exp(-pow(uv.x, 2.0) * 16.0);
    float sideRight = exp(-pow(uv.x - 1.0, 2.0) * 16.0);
    vec3 halation = vec3(1.0, 0.28, 0.12) * (sideLeft + sideRight) * 0.42;
    halation += vec3(1.0, 0.54, 0.24) * topGlow * 0.48;
    vec3 color = halation * breathe;
    gl_FragColor = vec4(clamp(color, 0.0, 1.0), clamp(length(color) * 0.72, 0.0, 0.75));
}
