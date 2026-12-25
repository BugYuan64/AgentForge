// Pool light · 水面焦散 | VideoCreator CC0-1.0 | WebGL 1 fragment shader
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

    vec2 world = p * 7.0;
    float first = 10.0;
    float second = 10.0;
    for (int x = -1; x <= 1; ++x) {
        for (int y = -1; y <= 1; ++y) {
            vec2 offset = vec2(float(x),float(y));
            vec2 cell = floor(world) + offset;
            float random = 6.28318 * hash21(cell);
            vec2 wave = sin(vec2(random, random * 2.8) + u_time * vec2(0.87,1.13));
            float d = length(offset + 0.5 + 0.37 * wave - fract(world));
            second = min(max(first, d), second);
            first = min(first, d);
        }
    }
    float strand = exp(-12.0 * (second - first));
    vec3 water = mix(vec3(0.01,0.29,0.49),vec3(0.22,0.72,0.69),uv.y);
    gl_FragColor = vec4(water + vec3(0.34,0.38,0.30) * strand + first * 0.12, 1.0);
}
