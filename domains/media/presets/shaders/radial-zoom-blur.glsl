// Radial zoom blur · 径向速度线冲击 | VideoCreator CC0-1.0 | WebGL 1 fragment shader
// Resolution in framebuffer pixels, time in seconds, progress in [0,1], beat energy in [0,1].
precision highp float;
uniform vec2 u_resolution;
uniform float u_time;
uniform float u_progress;
uniform float u_beatEnergy;

float hash11(float p) {
    p = fract(p * 0.1031);
    p *= p + 33.33;
    p *= p + p;
    return fract(p);
}

void main() {
    vec2 uv = gl_FragCoord.xy / u_resolution;
    vec2 p = uv - 0.5;
    p.x *= u_resolution.x / max(u_resolution.y, 1.0);
    float r = length(p);
    float angle = atan(p.y, p.x);
    float spokes = floor((angle + 3.1415926) * 26.0);
    float jitter = hash11(spokes + floor(u_time * 12.0));
    float streak = smoothstep(0.66, 0.98, jitter) * smoothstep(0.24, 0.88, r);
    float strength = streak * (0.18 + 0.82 * u_beatEnergy);
    vec3 color = mix(vec3(0.95, 0.97, 1.0), vec3(1.0, 0.82, 0.42), hash11(spokes * 1.9)) * strength;
    gl_FragColor = vec4(clamp(color, 0.0, 1.0), clamp(strength * 0.72, 0.0, 0.78));
}
