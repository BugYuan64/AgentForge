"""Project a vector onto a given direction and display the perpendicular residual."""

import numpy as np
from manim import (
    DOWN, LEFT, RIGHT, UP, Arrow, Create, DashedLine, FadeIn, Line,
    NumberPlane, RightAngle, Scene, Text, VGroup,
)


class VectorProjection(Scene):
    VECTOR = (2, 4)
    DIRECTION = (4, 1)

    def construct(self):
        self.camera.background_color = "#17222d"
        coral, green, ice = "#ff8b71", "#51edb9", "#c1d6eb"
        title = Text("Vector projection", weight="BOLD", font_size=41)
        title.to_corner(UP + LEFT, buff=0.6)
        plane = NumberPlane(
            x_range=[-1, 6, 1], y_range=[-1, 5, 1], x_length=6.3, y_length=5.4,
            axis_config={"color": "#7590a4", "stroke_width": 2},
            background_line_style={"stroke_color": "#344659", "stroke_width": 1.5},
        ).move_to(LEFT * 2.8 + DOWN * 0.47)
        a = np.array(self.VECTOR, dtype=float)
        b = np.array(self.DIRECTION, dtype=float)
        # Express the projection as a scalar multiple of the direction vector.
        factor = np.dot(a, b) / np.dot(b, b)
        point = factor * b
        start = plane.c2p(0, 0)
        foot = plane.c2p(*point)
        end = plane.c2p(*a)
        vector = Arrow(start, end, buff=0, color=coral)
        axis = Arrow(start, plane.c2p(*b), buff=0, color=ice)
        projection = Arrow(start, foot, buff=0, color=green, stroke_width=9)
        dashed = DashedLine(foot, end, color=coral, stroke_width=4)
        corner = RightAngle(Line(foot, start), Line(foot, end), length=0.23, color=green)
        legend = VGroup(
            Text(f"a = {self.VECTOR}", color=coral, font_size=29),
            Text(f"b = {self.DIRECTION}", color=ice, font_size=29),
            Text("k = (a · b) / (b · b)", font_size=27),
            Text(f"Projection = {factor:.3f} b", color=green, font_size=27),
        ).arrange(DOWN, aligned_edge=LEFT, buff=0.45).move_to(RIGHT * 3.52)
        self.play(FadeIn(title), Create(plane), run_time=1)
        self.play(Create(vector), FadeIn(legend[0]), run_time=0.88)
        self.play(Create(axis), FadeIn(legend[1]), run_time=0.88)
        self.play(Create(dashed), FadeIn(legend[2]), run_time=0.95)
        self.play(Create(projection), Create(corner), FadeIn(legend[3]), run_time=1.09)
        self.wait(1.5)
