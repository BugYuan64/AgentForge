shader_type canvas_item;
// SPDX-License-Identifier: MIT
// Leave transparent padding around the sprite for the outline.

uniform vec4 outline_color : source_color = vec4(1.0);
uniform float width_pixels : hint_range(0.0, 8.0, 1.0) = 1.0;

varying vec4 tint;

void vertex() {
	tint = COLOR;
}

float sample_alpha(sampler2D sprite, vec2 uv) {
	if (any(lessThan(uv, vec2(0.0))) || any(greaterThan(uv, vec2(1.0)))) {
		return 0.0;
	}
	return texture(sprite, uv).a;
}

void fragment() {
	vec4 base = COLOR;
	vec2 step_uv = TEXTURE_PIXEL_SIZE * width_pixels;
	float neighbor = max(
		max(sample_alpha(TEXTURE, UV + vec2(step_uv.x, 0.0)),
			sample_alpha(TEXTURE, UV - vec2(step_uv.x, 0.0))),
		max(sample_alpha(TEXTURE, UV + vec2(0.0, step_uv.y)),
			sample_alpha(TEXTURE, UV - vec2(0.0, step_uv.y)))
	);
	float edge = max(0.0, neighbor * tint.a - base.a) * outline_color.a;
	float alpha = base.a + edge;
	vec3 rgb = (base.rgb * base.a + outline_color.rgb * tint.rgb * edge) / max(alpha, 0.0001);
	COLOR = vec4(rgb, alpha);
}
