// Cold mill · 拉丝铝 | VideoCreator CC0-1.0 | WebGL 1 fragment shader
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

    float grain = hash21(vec2(floor(uv.y * u_resolution.y),0.4)) - 0.5;
    float scratch = hash21(floor(uv * vec2(22.0, u_resolution.y))) - 0.5;
    float reflection = p.x + 0.32 * p.y + 0.38 * sin(0.7 * u_time);
    float light = 0.38 + 0.13 * cos(5.0 * reflection) + 0.44 * exp(-7.5 * abs(reflection));
    float edge = 0.14 * exp(-17.0 * abs(reflection + 0.65));
    vec3 metal = vec3(0.89,0.95,1.02) * (light + edge + 0.088 * grain + 0.053 * scratch);
    gl_FragColor = vec4(metal, 1.0);
}
