// Mosaic flip · 翻转马赛克 | VideoCreator CC0-1.0 | WebGL 1 fragment shader
// Resolution in framebuffer pixels, time in seconds, progress in [0,1].
precision highp float;
uniform vec2 u_resolution;
uniform float u_time;
uniform float u_progress;
uniform sampler2D u_from;
uniform sampler2D u_to;

void main() {
    vec2 uv = gl_FragCoord.xy / u_resolution;
    // Preserve unmodified source and target, including alpha, at cut points.
    if (u_progress <= 0.0) { gl_FragColor = texture2D(u_from, uv); return; }
    if (u_progress >= 1.0) { gl_FragColor = texture2D(u_to, uv); return; }

    vec2 count = max(vec2(1.0),floor(u_resolution / u_resolution.y * 11.0));
    vec2 cell = floor(uv * count);
    float phase = (cell.x + cell.y) / (count.x + count.y);
    float tilt = clamp(2.4 * u_progress - 1.4 * phase, 0.0, 1.0);
    float width = max(0.002, abs(cos(tilt * 3.141593)));
    float x = (fract(uv.x * count.x) - 0.5) / width + 0.5;
    vec2 mapped = vec2((cell.x + clamp(x,0.0,1.0))/count.x,uv.y);
    vec4 face = mix(texture2D(u_from,mapped),texture2D(u_to,mapped),step(0.5,tilt));
    float visible = step(0.0,x) * step(x,1.0);
    gl_FragColor = vec4(mix(vec3(0.03,0.04,0.05),face.rgb*(0.5 + width * 0.5),visible),mix(1.0,face.a,visible));
}
