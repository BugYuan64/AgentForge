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


_FORBIDDEN_CALL_MODULES = ("subprocess", "socket", "urllib", "requests")
_FORBIDDEN_IMPORT_MODULES = (*_FORBIDDEN_CALL_MODULES, "http.client")
_DYNAMIC_EXEC_NAMES = {"eval", "exec", "__import__"}
_RANDOM_DRAW_METHODS = {"random", "uniform", "randint", "randrange", "choice", "gauss", "shuffle"}


def _is_version_or_feature_guard(test_node: ast.AST, guard_vars=None) -> bool:
    """Detect `if bpy.app.version ...`, `if hasattr(...)`, or boolean variables bound to them."""
    for node in ast.walk(test_node):
        if isinstance(node, ast.Name) and guard_vars and node.id in guard_vars:
            return True
        if isinstance(node, ast.Attribute) and node.attr in ("version", "compositing_node_group", "layers"):
            return True
        if isinstance(node, ast.Call) and isinstance(node.func, ast.Name) and node.func.id == "hasattr":
            return True
    return False


def scan_deprecated_apis(source: str, tree: ast.AST):
    issues = []
    guard_vars = set()
    nodes = list(ast.walk(tree))
    uses_color_attributes = any(
        isinstance(node, ast.Attribute) and node.attr == "color_attributes" for node in nodes
    )
    for node in nodes:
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
            elif node.value == "ShaderNodeVolumeScatter":
                add_issue(
                    "CYCLES_VOLUME_SCATTER_PERF_RISK",
                    "info" if guarded else "warning",
                    node.lineno,
                    "Large volumetric scatter boxes can slow Cycles GPU renders by 2-3x.",
                    "Use a mist pass or an atmospheric sky instead.",
                )

        if (
            uses_color_attributes
            and isinstance(node, ast.Call)
            and _qualified_call_name(node.func, {}) == "bpy.ops.export_scene.gltf"
            and not any(keyword.arg == "export_vertex_color" for keyword in node.keywords)
        ):
            add_issue(
                "GLTF_MISSING_VERTEX_COLOR_EXPORT",
                "info" if guarded else "warning",
                node.lineno,
                "COLOR_0 vertex-color masks may be dropped on GLB export.",
                'Set export_vertex_color="ACTIVE" and export_all_vertex_colors=True.',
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

        if isinstance(node, (ast.Assign, ast.AnnAssign)) and node.value is not None:
            targets = node.targets if isinstance(node, ast.Assign) else [node.target]
            value = node.value
            number = None
            if isinstance(value, ast.Constant) and type(value.value) in (int, float):
                number = value.value
            elif (
                isinstance(value, ast.UnaryOp)
                and isinstance(value.op, (ast.UAdd, ast.USub))
                and isinstance(value.operand, ast.Constant)
                and type(value.operand.value) in (int, float)
            ):
                number = -value.operand.value if isinstance(value.op, ast.USub) else value.operand.value
            for target in targets:
                if not isinstance(target, ast.Attribute):
                    continue
                if target.attr == "parametrization" and isinstance(value, ast.Constant) and value.value == "DIRECT_COLORING":
                    add_issue(
                        "BLENDER_53_HAIR_BSDF_DIRECT_COLORING",
                        "info" if guarded else "error",
                        node.lineno,
                        "DIRECT_COLORING is no longer a Hair BSDF parametrization in Blender 5.3+.",
                        "Use COLOR for direct coloring. The supported values are ABSORPTION, MELANIN, and COLOR.",
                    )
                elif target.attr == "aperture_fstop" and number is not None and number < 2.8:
                    add_issue(
                        "OPTICS_EXCESSIVE_SHALLOW_DOF",
                        "info" if guarded else "warning",
                        node.lineno,
                        "An aperture below f/2.8 can obscure hero geometry and details with shallow depth of field.",
                        "Use f/2.8 or higher and check focus across the hero geometry.",
                    )

        if isinstance(node, ast.Attribute):
            if node.attr == "fcurves" and (
                (isinstance(node.value, ast.Name) and "action" in node.value.id.lower())
                or (isinstance(node.value, ast.Attribute) and "action" in node.value.attr.lower())
            ):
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
            elif node.attr == "child_nbr":
                add_issue(
                    "BLENDER_5_HAIR_PARTICLE_CHILD_NBR",
                    "info" if guarded else "error",
                    node.lineno,
                    "The hair particle child_nbr attribute was renamed in Blender 5.x.",
                    "Use child_percent or guard the legacy attribute for older Blender versions.",
                )

        for child in ast.iter_child_nodes(node):
            visit(child, guarded)

    visit(tree, False)
    return issues


def _qualified_call_name(node: ast.AST, module_aliases: dict) -> str:
    attributes = []
    while isinstance(node, ast.Attribute):
        attributes.append(node.attr)
        node = node.value
    if not isinstance(node, ast.Name):
        return ""
    if not attributes:
        return node.id
    return ".".join([module_aliases.get(node.id, node.id), *reversed(attributes)])


def scan_security_issues(tree: ast.AST):
    nodes = list(ast.walk(tree))
    module_aliases = {}
    seed_names = set()
    socket_is_variable = False
    for node in nodes:
        if isinstance(node, ast.Import):
            for alias in node.names:
                if alias.asname:
                    module_aliases[alias.asname] = alias.name
                else:
                    root = alias.name.partition(".")[0]
                    module_aliases[root] = root
        elif isinstance(node, ast.ImportFrom) and node.level == 0 and node.module == "random":
            seed_names.update(alias.asname or alias.name for alias in node.names if alias.name == "seed")
        elif (
            isinstance(node, ast.Name) and node.id == "socket" and isinstance(node.ctx, ast.Store)
        ) or (isinstance(node, ast.arg) and node.arg == "socket"):
            socket_is_variable = True

    call_names = {node: _qualified_call_name(node.func, module_aliases) for node in nodes if isinstance(node, ast.Call)}
    seeded = any(name == "random.seed" or name in seed_names for name in call_names.values())
    issues = []

    def add_issue(node, code, message, suggested_fix, severity="error"):
        issues.append({
            "code": code,
            "severity": severity,
            "line": node.lineno,
            "message": message,
            "suggestedFix": suggested_fix,
        })

    relevant_nodes = (node for node in nodes if isinstance(node, (ast.Import, ast.ImportFrom, ast.Call)))
    for node in sorted(relevant_nodes, key=lambda node: (node.lineno, node.col_offset)):
        if isinstance(node, ast.Call):
            name = call_names[node]
            if name in _DYNAMIC_EXEC_NAMES:
                add_issue(
                    node, "SECURITY_DYNAMIC_EXEC", f"Calling {name} executes dynamic Python code.",
                    "Use explicit function calls and static imports.",
                )
            root, _, member = name.partition(".")
            forbidden_module_call = member and root in _FORBIDDEN_CALL_MODULES and not (
                root == "socket" and socket_is_variable and "socket" not in module_aliases
            )
            if (
                forbidden_module_call
                or (root == "os" and (member in ("system", "popen") or (member.startswith("exec") and "." not in member)))
                or name == "shutil.rmtree"
            ):
                add_issue(
                    node, "SECURITY_FORBIDDEN_CALL", f"Calling {name} is forbidden in Blender scene scripts.",
                    "Use Blender APIs and local project data for scene generation.",
                )
            if name in ("bpy.ops.wm.save_as_mainfile", "bpy.ops.wm.save_mainfile"):
                for keyword in node.keywords:
                    if keyword.arg != "filepath" or not isinstance(keyword.value, ast.Constant):
                        continue
                    filepath = keyword.value.value
                    if isinstance(filepath, str) and (
                        filepath.startswith(("/", "\\"))
                        or re.match(r"^[A-Za-z]:[/\\]", filepath)
                        or ".." in re.split(r"[/\\]", filepath)
                    ):
                        add_issue(
                            node, "SECURITY_UNSAFE_SAVE_PATH",
                            "The Blender save filepath is absolute or contains a parent directory segment.",
                            "Use a project-relative filepath or a path supplied by the runner.",
                        )
            if not seeded and root == "random" and member in _RANDOM_DRAW_METHODS:
                add_issue(
                    node, "DETERMINISM_UNSEEDED_RANDOM",
                    "The script uses Python's random module without seeding it.",
                    "Call random.seed(...) with a fixed seed before generating random values.",
                    "warning",
                )
            continue

        if isinstance(node, ast.Import):
            modules = [alias.name for alias in node.names]
        elif node.level == 0 and node.module:
            modules = [node.module]
            if node.module == "http" and any(alias.name == "client" for alias in node.names):
                modules = ["http.client"]
        else:
            continue
        for module in modules:
            if any(module == prefix or module.startswith(prefix + ".") for prefix in _FORBIDDEN_IMPORT_MODULES):
                add_issue(
                    node, "SECURITY_FORBIDDEN_IMPORT", f"Importing {module} is forbidden in Blender scene scripts.",
                    "Remove the import and use Blender APIs or local project data.",
                )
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
    with open(image_path, "rb") as image:
        raw = image.read()
    if not raw.startswith(b"\x89PNG\r\n\x1a\n"):
        return {
            "path": os.path.abspath(image_path),
            "validPng": False,
            "width": 0,
            "height": 0,
            "isNearBlack": False,
            "isAllTransparent": False,
            "warnings": ["File does not have a valid PNG signature"],
        }

    width = height = bit_depth = color_type = interlace = 0
    idat_chunks = []
    warnings = []
    pos = 8
    while pos < len(raw):
        if pos + 8 > len(raw):
            warnings.append(f"Truncated PNG chunk header at byte {pos}")
            break
        length = struct.unpack_from(">I", raw, pos)[0]
        ctype = raw[pos + 4 : pos + 8]
        if length > len(raw) - (pos + 12):
            chunk_name = ctype.decode("ascii", errors="replace")
            warnings.append(f"Truncated or corrupt PNG chunk {chunk_name} at byte {pos}")
            break
        chunk_data = raw[pos + 8 : pos + 8 + length]
        pos += 12 + length
        if ctype == b"IHDR":
            if length != 13:
                warnings.append("PNG IHDR chunk has an invalid length")
                break
            width, height, bit_depth, color_type = struct.unpack_from(">IIBB", chunk_data)
            interlace = chunk_data[12]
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
        "warnings": warnings,
    }
    if not result["validPng"]:
        warnings.append("PNG IHDR is missing or has invalid zero dimensions")
        return result

    if interlace != 0 or (bit_depth, color_type) not in {(8, 2), (8, 6), (16, 2), (16, 6)}:
        warnings.append(
            f"Skipped pixel luminance check for unsupported PNG format "
            f"(bit_depth={bit_depth}, color_type={color_type}, interlace={interlace})"
        )
        return result
    if not idat_chunks:
        warnings.append("Skipped pixel luminance check because PNG has no IDAT chunks")
        return result

    # PNG filters operate on bytes. For 16-bit channels, sample only the high byte.
    channel_width = bit_depth // 8
    has_alpha = color_type == 6
    bpp = (4 if has_alpha else 3) * channel_width
    stride = width * bpp
    try:
        data = zlib.decompress(b"".join(idat_chunks))
    except zlib.error as exc:
        warnings.append(f"Could not decode PNG pixel data: {exc}")
        return result
    if len(data) < height * (stride + 1):
        warnings.append("Could not decode PNG pixel data: decompressed scanlines are truncated")
        return result

    prev_row = bytearray(stride)
    step_y = max(1, height // 64)
    step_x = max(1, width // 64)
    lumas = []
    transparent_count = 0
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
        elif filt != 0:
            warnings.append(f"Could not decode PNG pixel data: invalid filter {filt} on row {y + 1}")
            return result
        if y % step_y == 0:
            for x in range(0, width, step_x):
                idx = x * bpp
                r, g, b = row[idx], row[idx + channel_width], row[idx + 2 * channel_width]
                if has_alpha and row[idx + 3 * channel_width] < 8:
                    transparent_count += 1
                lumas.append(0.2126 * r + 0.7152 * g + 0.0722 * b)
        prev_row = row

    mean_luma = sum(lumas) / len(lumas)
    std_luma = (sum((v - mean_luma) ** 2 for v in lumas) / len(lumas)) ** 0.5
    grid_width = (width + step_x - 1) // step_x
    grid_height = len(lumas) // grid_width
    center_laplacian = 0.0
    center_samples = 0
    for y in range(max(1, grid_height // 4), min(grid_height - 1, 3 * grid_height // 4)):
        for x in range(max(1, grid_width // 4), min(grid_width - 1, 3 * grid_width // 4)):
            i = y * grid_width + x
            center_laplacian += abs(
                4 * lumas[i] - lumas[i - 1] - lumas[i + 1]
                - lumas[i - grid_width] - lumas[i + grid_width]
            )
            center_samples += 1
    trans_ratio = transparent_count / len(lumas)
    result["meanLuma"] = round(mean_luma, 2)
    result["lumaStdDev"] = round(std_luma, 2)
    result["centerSharpness"] = round(center_laplacian / max(1, center_samples), 2)
    result["transparentRatio"] = round(trans_ratio, 4)
    result["isAllTransparent"] = trans_ratio >= 0.99
    result["isNearBlack"] = not result["isAllTransparent"] and mean_luma < 6.0 and std_luma < 5.0
    if result["isAllTransparent"]:
        warnings.append("Rendered PNG frame is completely transparent")
    elif result["isNearBlack"]:
        warnings.append(f"Rendered PNG frame is near-black (meanLuma={result['meanLuma']}, std={result['lumaStdDev']})")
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


def discover_local_siblings(entry_path: str, max_files: int = 32) -> list[str]:
    entry_path = os.path.abspath(entry_path)
    script_dir = os.path.dirname(entry_path)
    if os.path.islink(script_dir) or os.path.islink(entry_path):
        return []

    real_script_dir = os.path.realpath(script_dir)
    siblings = []
    visited = {os.path.normcase(entry_path)}

    def contained_file(candidate):
        return (
            os.path.commonpath([script_dir, candidate]) == script_dir
            and not os.path.islink(candidate)
            and os.path.isfile(candidate)
        )

    def add_file(candidate):
        key = os.path.normcase(candidate)
        if key not in visited and len(siblings) < max_files:
            visited.add(key)
            siblings.append(candidate)

    def resolve_module(base_dir, module):
        for part in module.split(".") if module else ():
            directory = os.path.join(base_dir, part)
            if os.path.commonpath([script_dir, directory]) != script_dir:
                break

            real_directory = os.path.join(real_script_dir, os.path.relpath(directory, script_dir))
            is_local_dir = (
                os.path.isdir(directory)
                and not os.path.islink(directory)
                and os.path.normcase(os.path.realpath(directory)) == os.path.normcase(real_directory)
            )
            package_entry = os.path.join(directory, "__init__.py")
            if is_local_dir and contained_file(package_entry):
                add_file(package_entry)
            elif contained_file(directory + ".py"):
                add_file(directory + ".py")
                break
            elif not is_local_dir:
                break
            base_dir = directory

    def scan_imports(script_path):
        try:
            with open(script_path, "r", encoding="utf-8-sig") as script:
                tree = ast.parse(script.read(), filename=script_path)
        except (SyntaxError, OSError, UnicodeError):
            return

        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                for alias in node.names:
                    resolve_module(script_dir, alias.name)
            elif isinstance(node, ast.ImportFrom):
                base_dir = os.path.dirname(script_path) if node.level else script_dir
                for _ in range(max(0, node.level - 1)):
                    if base_dir == script_dir:
                        break
                    base_dir = os.path.dirname(base_dir)
                else:
                    module = node.module or ""
                    resolve_module(base_dir, module)
                    for alias in node.names:
                        if alias.name != "*":
                            resolve_module(base_dir, f"{module}.{alias.name}" if module else alias.name)

    scan_imports(entry_path)
    for sibling in siblings:
        if len(siblings) >= max_files:
            break
        scan_imports(sibling)
    return siblings


def main():
    parser = argparse.ArgumentParser(prog="blender_script_verify.py")
    parser.add_argument("--script", required=True)
    parser.add_argument("--include-siblings", action="store_true")
    parser.add_argument("--image", action="append", default=[])
    parser.add_argument("--log", default="")
    args = parser.parse_args()

    script_path = os.path.abspath(args.script)
    syntax_ok = True
    syntax_errors = []
    deprecated_issues = []
    blocking_issues = []
    script_dir = os.path.dirname(script_path)
    checked_files = [os.path.basename(script_path)]

    if not os.path.isfile(script_path):
        syntax_ok = False
        msg = f"Script file not found: {script_path}"
        syntax_errors.append(msg)
        blocking_issues.append(msg)
    else:
        siblings = discover_local_siblings(script_path) if args.include_siblings else []
        for candidate in [script_path, *siblings]:
            relative_path = os.path.relpath(candidate, script_dir).replace(os.sep, "/")
            is_sibling = candidate != script_path
            prefix = f"[{relative_path}] " if is_sibling else ""
            if is_sibling:
                checked_files.append(relative_path)
            try:
                with open(candidate, "r", encoding="utf-8-sig") as script:
                    source = script.read()
                compile(source, candidate, "exec")
                tree = ast.parse(source, filename=candidate)
                issues = scan_deprecated_apis(source, tree)
                issues.extend(scan_security_issues(tree))
                for issue in issues:
                    if is_sibling:
                        issue["file"] = relative_path
                    if issue["severity"] == "error":
                        blocking_issues.append(
                            f"{prefix}[{issue['code']}] line {issue['line']}: {issue['message']}"
                        )
                deprecated_issues.extend(issues)
            except (SyntaxError, OSError, UnicodeError) as exc:
                syntax_ok = False
                detail = str(exc)
                if isinstance(exc, SyntaxError):
                    detail = f"SyntaxError at line {exc.lineno}: {exc.msg}"
                msg = prefix + detail
                syntax_errors.append(msg)
                blocking_issues.append(msg)

    frame_checks = [inspect_png_image(img) for img in args.image]
    for chk in frame_checks:
        if not chk["validPng"] or chk["isNearBlack"] or chk["isAllTransparent"]:
            blocking_issues.extend(chk["warnings"] or [f"Invalid frame image: {chk['path']}"])

    log_alerts = []
    if args.log and os.path.isfile(args.log):
        with open(args.log, "r", encoding="utf-8", errors="replace") as log:
            log_alerts = scan_render_logs(log.read())
        for alert in log_alerts:
            if alert["severity"] == "error":
                blocking_issues.append(f"[{alert['code']}] {alert['message']}")

    report = {
        "ok": len(blocking_issues) == 0,
        "scriptPath": script_path,
        "checkedFiles": checked_files,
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
