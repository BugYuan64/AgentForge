"""Deterministic Blender 5.3+ scene script verifier (pure Python 3 stdlib, no Blender required).

Run via:
  python domains/modeling/tools/blender_script_verify.py --script <scene.py> [--image <frame.png>] [--log <stderr.log>]
"""
import argparse
import ast
import json
import os
import re
import struct
import sys
import zlib


def _is_version_or_feature_guard(test_node: ast.AST, guard_vars=None) -> bool:
    """Detect `if bpy.app.version ...`, `if hasattr(...)`, or boolean variables bound to them."""
    src = ast.dump(test_node)
    if (
        "attr='version'" in src
        or "id='hasattr'" in src
        or "attr='compositing_node_group'" in src
        or "attr='layers'" in src
    ):
        return True
    if guard_vars:
        for var in guard_vars:
            if f"id='{var}'" in src:
                return True
    return False


def scan_deprecated_apis(source: str, tree: ast.AST):
    issues = []
    guard_vars = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Assign) and _is_version_or_feature_guard(node.value):
            for target in node.targets:
                if isinstance(target, ast.Name):
                    guard_vars.add(target.id)

    def add_issue(code: str, severity: str, line: int, message: str, suggested_fix: str):
        issues.append(
            {
                "code": code,
                "severity": severity,
                "line": line,
                "message": message,
                "suggestedFix": suggested_fix,
            }
        )

    def visit(node: ast.AST, guarded: bool = False):
        if isinstance(node, ast.If):
            branch_guarded = guarded or _is_version_or_feature_guard(node.test, guard_vars)
            for child in node.body:
                visit(child, branch_guarded)
            for child in node.orelse:
                visit(child, branch_guarded)
            return

        if isinstance(node, ast.Constant) and isinstance(node.value, str):
            if node.value == "CompositorNodeComposite":
                add_issue(
                    "BLENDER_53_REMOVED_COMPOSITE_NODE",
                    "info" if guarded else "error",
                    getattr(node, "lineno", 1),
                    "CompositorNodeComposite was removed in Blender 5.3+.",
                    "Use scene.compositing_node_group + NodeGroupOutput, or call blender_helper.setup_compositor_glare(scene).",
                )

        if isinstance(node, ast.Assign):
            for target in node.targets:
                if isinstance(target, ast.Attribute):
                    if (
                        target.attr == "glare_type"
                        and isinstance(node.value, ast.Constant)
                        and node.value.value == "FOG_GLOW"
                    ):
                        add_issue(
                            "BLENDER_53_GLARE_ENUM_LITERAL",
                            "info" if guarded else "warning",
                            getattr(node, "lineno", 1),
                            "Direct glare_type = 'FOG_GLOW' can fail under Blender 5.3 enum changes.",
                            "Resolve glare_type via glare.bl_rna.properties['glare_type'].enum_items or blender_helper.setup_compositor_glare().",
                        )
                    elif (
                        target.attr == "use_nodes"
                        and isinstance(node.value, ast.Constant)
                        and node.value.value is True
                        and isinstance(target.value, ast.Name)
                        and "scene" in target.value.id.lower()
                    ):
                        add_issue(
                            "BLENDER_53_LEGACY_SCENE_COMPOSITOR",
                            "info" if guarded else "warning",
                            getattr(node, "lineno", 1),
                            "scene.use_nodes = True / scene.node_tree compositor API is deprecated/replaced in Blender 5.3+.",
                            "Guard with hasattr(scene, 'compositing_node_group') or call blender_helper.setup_compositor_glare(scene).",
                        )

        if isinstance(node, ast.Attribute):
            if node.attr == "fcurves" and isinstance(node.value, ast.Name) and "action" in node.value.id.lower():
                add_issue(
                    "BLENDER_5_LAYERED_ACTION_FCURVES",
                    "info" if guarded else "warning",
                    getattr(node, "lineno", 1),
                    "Direct action.fcurves access breaks under Blender 5.x layered actions.",
                    "Iterate action.layers -> strips -> channelbags -> fcurves (with hasattr(action, 'layers') fallback).",
                )
            elif node.attr in ("obj", "stl") and isinstance(node.value, ast.Attribute):
                parent_attr = node.value.attr
                if parent_attr in ("import_scene", "import_mesh"):
                    add_issue(
                        "BLENDER_4_REMOVED_LEGACY_IMPORTER",
                        "info" if guarded else "error",
                        getattr(node, "lineno", 1),
                        f"Legacy importer bpy.ops.{parent_attr}.{node.attr} was removed in Blender 4+.",
                        f"Use bpy.ops.wm.{node.attr}_import() instead.",
                    )

        for child in ast.iter_child_nodes(node):
            visit(child, guarded)

    visit(tree, False)
    return issues


def _paeth(a: int, b: int, c: int) -> int:
    p = a + b - c
    pa, pb, pc = abs(p - a), abs(p - b), abs(p - c)
    if pa <= pb and pa <= pc:
        return a
    if pb <= pc:
        return b
    return c


def inspect_png_image(image_path: str):
    if not os.path.isfile(image_path):
        return {
            "path": os.path.abspath(image_path),
            "validPng": False,
            "width": 0,
            "height": 0,
            "isNearBlack": False,
            "isAllTransparent": False,
            "warnings": [f"Image file not found: {image_path}"],
        }
    raw = open(image_path, "rb").read()
    if len(raw) < 33 or raw[:8] != b"\x89PNG\r\n\x1a\n":
        return {
            "path": os.path.abspath(image_path),
            "validPng": False,
            "width": 0,
            "height": 0,
            "isNearBlack": False,
            "isAllTransparent": False,
            "warnings": ["File does not have a valid PNG signature"],
        }

    width = height = bit_depth = color_type = 0
    idat_chunks = []
    pos = 8
    while pos + 12 <= len(raw):
        length = struct.unpack(">I", raw[pos : pos + 4])[0]
        ctype = raw[pos + 4 : pos + 8]
        chunk_data = raw[pos + 8 : pos + 8 + length]
        pos += 12 + length
        if ctype == b"IHDR" and len(chunk_data) >= 13:
            width, height, bit_depth, color_type = struct.unpack(">IIBB", chunk_data[:10])
        elif ctype == b"IDAT":
            idat_chunks.append(chunk_data)
        elif ctype == b"IEND":
            break

    result = {
        "path": os.path.abspath(image_path),
        "validPng": width > 0 and height > 0,
        "width": width,
        "height": height,
        "isNearBlack": False,
        "isAllTransparent": False,
        "warnings": [],
    }
    if not result["validPng"]:
        result["warnings"].append("PNG IHDR has invalid zero dimensions")
        return result

    # Pure-stdlib pixel sampling for standard 8-bit RGB (2) / RGBA (6) non-interlaced PNGs
    if bit_depth == 8 and color_type in (2, 6) and idat_chunks:
        bpp = 3 if color_type == 2 else 4
        stride = width * bpp
        try:
            data = zlib.decompress(b"".join(idat_chunks))
            if len(data) >= height * (stride + 1):
                prev_row = bytearray(stride)
                step_y = max(1, height // 64)
                step_x = max(1, width // 64)
                lumas = []
                transparent_count = 0
                sampled_count = 0
                offset = 0
                for y in range(height):
                    filt = data[offset]
                    row = bytearray(data[offset + 1 : offset + 1 + stride])
                    offset += 1 + stride
                    if filt == 1:
                        for i in range(bpp, stride):
                            row[i] = (row[i] + row[i - bpp]) & 0xFF
                    elif filt == 2:
                        for i in range(stride):
                            row[i] = (row[i] + prev_row[i]) & 0xFF
                    elif filt == 3:
                        for i in range(stride):
                            left = row[i - bpp] if i >= bpp else 0
                            row[i] = (row[i] + ((left + prev_row[i]) >> 1)) & 0xFF
                    elif filt == 4:
                        for i in range(stride):
                            left = row[i - bpp] if i >= bpp else 0
                            up = prev_row[i]
                            up_left = prev_row[i - bpp] if i >= bpp else 0
                            row[i] = (row[i] + _paeth(left, up, up_left)) & 0xFF
                    if y % step_y == 0:
                        for x in range(0, width, step_x):
                            idx = x * bpp
                            r, g, b = row[idx], row[idx + 1], row[idx + 2]
                            a = row[idx + 3] if bpp == 4 else 255
                            sampled_count += 1
                            if a < 8:
                                transparent_count += 1
                            lumas.append(0.2126 * r + 0.7152 * g + 0.0722 * b)
                    prev_row = row
                if sampled_count > 0:
                    mean_luma = sum(lumas) / len(lumas)
                    var = sum((v - mean_luma) ** 2 for v in lumas) / len(lumas)
                    std_luma = var ** 0.5
                    trans_ratio = transparent_count / sampled_count
                    result["meanLuma"] = round(mean_luma, 2)
                    result["lumaStdDev"] = round(std_luma, 2)
                    result["transparentRatio"] = round(trans_ratio, 4)
                    result["isAllTransparent"] = trans_ratio >= 0.99
                    result["isNearBlack"] = (not result["isAllTransparent"]) and mean_luma < 6.0 and std_luma < 5.0
                    if result["isAllTransparent"]:
                        result["warnings"].append("Rendered PNG frame is completely transparent")
                    elif result["isNearBlack"]:
                        result["warnings"].append(
                            f"Rendered PNG frame is near-black (meanLuma={result['meanLuma']}, std={result['lumaStdDev']})"
                        )
        except Exception as exc:
            result["warnings"].append(f"Could not decode PNG pixel data: {exc}")
    return result


def scan_render_logs(log_text: str):
    alerts = []
    if not log_text:
        return alerts
    patterns = [
        ("EEVEE_SHADOW_BUFFER_FULL", "error", r"shadow buffer full"),
        ("PYTHON_TRACEBACK", "error", r"traceback \(most recent call last\)"),
        ("BLENDER_ATTRIBUTE_ERROR", "error", r"attributeerror:.*"),
        ("BLENDER_ENUM_TYPE_ERROR", "error", r"typeerror:.*enum.*not found"),
        ("GPU_BACKEND_ERROR", "error", r"(?:cuda|hip|optix|vulkan)\s+error"),
    ]
    seen = set()
    for raw_line in log_text.splitlines():
        line = raw_line.strip()
        if not line:
            continue
        low = line.lower()
        for code, severity, pattern in patterns:
            if re.search(pattern, low):
                key = (code, line[:120])
                if key not in seen:
                    seen.add(key)
                    alerts.append({"code": code, "severity": severity, "message": line[:240]})
                break
        else:
            if low.startswith("warning:"):
                key = ("BLENDER_WARNING", line[:120])
                if key not in seen:
                    seen.add(key)
                    alerts.append({"code": "BLENDER_WARNING", "severity": "warning", "message": line[:240]})
    return alerts


def main():
    parser = argparse.ArgumentParser(prog="blender_script_verify.py")
    parser.add_argument("--script", required=True)
    parser.add_argument("--image", action="append", default=[])
    parser.add_argument("--log", default="")
    args = parser.parse_args()

    script_path = os.path.abspath(args.script)
    syntax_ok = True
    syntax_errors = []
    deprecated_issues = []
    blocking_issues = []

    if not os.path.isfile(script_path):
        syntax_ok = False
        msg = f"Script file not found: {script_path}"
        syntax_errors.append(msg)
        blocking_issues.append(msg)
    else:
        source = open(script_path, "r", encoding="utf-8-sig").read()
        try:
            compile(source, script_path, "exec")
            tree = ast.parse(source, filename=script_path)
            deprecated_issues = scan_deprecated_apis(source, tree)
            for issue in deprecated_issues:
                if issue["severity"] == "error":
                    blocking_issues.append(f"[{issue['code']}] line {issue['line']}: {issue['message']}")
        except SyntaxError as exc:
            syntax_ok = False
            msg = f"SyntaxError at line {exc.lineno}: {exc.msg}"
            syntax_errors.append(msg)
            blocking_issues.append(msg)

    frame_checks = [inspect_png_image(img) for img in args.image]
    for chk in frame_checks:
        if not chk["validPng"] or chk["isNearBlack"] or chk["isAllTransparent"]:
            blocking_issues.extend(chk["warnings"] or [f"Invalid frame image: {chk['path']}"])

    log_alerts = []
    if args.log and os.path.isfile(args.log):
        log_alerts = scan_render_logs(open(args.log, "r", encoding="utf-8", errors="replace").read())
        for alert in log_alerts:
            if alert["severity"] == "error":
                blocking_issues.append(f"[{alert['code']}] {alert['message']}")

    report = {
        "ok": len(blocking_issues) == 0,
        "scriptPath": script_path,
        "syntaxOk": syntax_ok,
        "syntaxErrors": syntax_errors,
        "deprecatedApiIssues": deprecated_issues,
        "frameChecks": frame_checks,
        "logAlerts": log_alerts,
        "blockingIssues": blocking_issues,
    }
    print(json.dumps(report, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
