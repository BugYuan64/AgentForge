shader_type canvas_item;
// SPDX-License-Identifier: MIT
// Progress reveals the item from the start of the selected UV direction.

uniform vec2 direction = vec2(1.0, 0.0);
uniform float progress : hint_range(0.0, 1.0) = 0.0;
uniform float softness : hint_range(0.0, 0.5) = 0.08;

void fragment() {
	vec2 axis = direction;
	float span = abs(axis.x) + abs(axis.y);
	if (span < 0.0001) {
		axis = vec2(1.0, 0.0);
		span = 1.0;
	}
	float position = dot(UV - vec2(0.5), axis) / span + 0.5;
	float feather = max(softness, 0.0001);
	float edge = mix(-feather, 1.0 + feather, progress);
	COLOR.a *= 1.0 - smoothstep(edge - feather, edge + feather, position);
}
