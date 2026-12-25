"""Show the distance layers of an unweighted graph, then reconstruct one shortest path."""

from manim import (
    DOWN, LEFT, UP, Circle, Create, FadeIn, LaggedStart, Line, Scene,
    Text, VGroup,
)


class BreadthFirst(Scene):
    POSITIONS = {
        "A": (-5, 0), "B": (-2.5, 1.4), "C": (-2.5, -1.4),
        "D": (0, 1.4), "E": (0, -1.4), "F": (2.5, 1.4),
        "G": (2.5, -1.4), "H": (5, 0),
    }
    EDGES = ("AB", "AC", "BD", "BE", "CE", "DE", "DF", "EG", "FG", "FH", "GH")
    START, GOAL = "A", "H"

    def construct(self):
        self.camera.background_color = "#14242e"
        accent, path_color = "#50d3c6", "#ffcb72"
        title = Text("Breadth-first search", font_size=41, weight="BOLD")
        title.to_corner(UP + LEFT, buff=0.63)
        nodes, links, neighbors = {}, {}, {}
        for name, (x, y) in self.POSITIONS.items():
            ring = Circle(radius=0.38, color="#97b5bb", fill_color="#21333b", fill_opacity=1, stroke_width=3)
            nodes[name] = VGroup(ring, Text(name, font_size=27)).move_to([x, y, 0]).set_z_index(2)
            neighbors[name] = []
        for a, b in self.EDGES:
            neighbors[a].append(b)
            neighbors[b].append(a)
            links[frozenset((a, b))] = Line(nodes[a].get_center(), nodes[b].get_center(), color="#516975")
        self.play(FadeIn(title), Create(VGroup(*links.values())), run_time=0.78)
        self.play(LaggedStart(*(FadeIn(node) for node in nodes.values()), lag_ratio=0.1), run_time=0.85)

        # First discovery fixes the shortest distance and one parent per vertex.
        parent = {self.START: None}
        frontier = [self.START]
        distance = 0
        caption = Text(f"Start at {self.START}", font_size=30).to_edge(DOWN, buff=0.64)
        self.play(FadeIn(caption), run_time=0.4)
        while frontier:
            animations = []
            following = []
            for node in frontier:
                animations.append(nodes[node][0].animate.set_fill("#087770").set_stroke(accent))
                if parent[node]:
                    edge = links[frozenset((node, parent[node]))]
                    animations.append(edge.animate.set_color(accent))
                for other in neighbors[node]:
                    if other not in parent:
                        parent[other] = node
                        following.append(other)
            label = Text(f"Distance {distance}     {'   '.join(frontier)}", color=accent, font_size=30)
            self.remove(caption)
            caption = label.move_to(caption)
            self.add(caption)
            self.play(*animations, run_time=0.74)
            if self.GOAL in frontier:
                break
            frontier = following
            distance += 1
        route = [self.GOAL]
        while parent[route[-1]]:
            route.append(parent[route[-1]])
        route.reverse()
        edges = [links[frozenset(pair)] for pair in zip(route, route[1:])]
        result = Text(f"{'  →  '.join(route)}     ({len(edges)} edges)", font_size=30, color=path_color)
        self.remove(caption)
        self.play(
            LaggedStart(*(edge.animate.set_stroke(path_color, 9) for edge in edges), lag_ratio=0.25),
            FadeIn(result.move_to(caption)), run_time=1.25,
        )
        self.wait(1)
