extends Node2D
# SPDX-License-Identifier: MIT

@export var target_root: Node
@export var overlay_enabled: bool = false:
	set(value):
		overlay_enabled = value
		queue_redraw()
@export var outline_color: Color = Color(1.0, 1.0, 1.0, 0.9)


func _process(_delta: float) -> void:
	if overlay_enabled:
		queue_redraw()


func _draw() -> void:
	if not overlay_enabled:
		return
	var root_node: Node = target_root if is_instance_valid(target_root) else get_parent()
	if not is_instance_valid(root_node):
		return
	var overlay_inverse: Transform2D = global_transform.affine_inverse()
	if root_node is CollisionShape2D:
		_draw_bounds(root_node as CollisionShape2D, overlay_inverse)
	for child in root_node.find_children("*", "CollisionShape2D", true, false):
		_draw_bounds(child as CollisionShape2D, overlay_inverse)


func _draw_bounds(collider: CollisionShape2D, overlay_inverse: Transform2D) -> void:
	if collider.shape == null or collider.disabled:
		return
	draw_set_transform_matrix(overlay_inverse * collider.global_transform)
	draw_rect(collider.shape.get_rect(), outline_color, false)
