"""Unroll the height of a rotating unit-radius vector into a sine graph."""

import math
from manim import (
    LEFT, UP, Axes, Circle, Create, Dot, FadeIn, Line, Scene, Text,
    ValueTracker, always_redraw, linear,
)


class UnitCircle(Scene):
    REVOLUTIONS = 2
    SECONDS_PER_TURN = 3.5
    RADIUS = 1.46

    def construct(self):
        self.camera.background_color = "#101421"
        aqua, magenta, gold = "#60ded3", "#ed8ac1", "#ffd483"
        title = Text("From rotation to sine", font_size=41, weight="BOLD")
        title.to_corner(UP + LEFT, buff=0.62)
        center = LEFT * 4.6
        limit = math.tau * self.REVOLUTIONS
        axes = Axes(
            x_range=[0, limit, math.pi], y_range=[-1, 1, 1], x_length=8.25, y_length=2 * self.RADIUS,
            axis_config={"include_tip": False, "color": "#678497", "stroke_width": 2},
        ).move_to([1.96, 0, 0])
        circle = Circle(radius=self.RADIUS, color=aqua, stroke_width=4).move_to(center)
        diameter = Line(circle.get_left(), circle.get_right(), color="#678497", stroke_width=2)
        angle = ValueTracker(0)

        def tip():
            return center + self.RADIUS * (UP * math.sin(angle.get_value()) - LEFT * math.cos(angle.get_value()))

        def sample():
            return axes.c2p(angle.get_value(), math.sin(angle.get_value()))

        # Every object reads the same angular coordinate on every frame.
        arm = always_redraw(lambda: Line(center, tip(), color=gold, stroke_width=5))
        guide = always_redraw(lambda: Line(tip(), sample(), color="#768096", stroke_width=2))
        point = always_redraw(lambda: Dot(tip(), color=gold, radius=0.102))
        current = always_redraw(lambda: Dot(sample(), color=magenta, radius=0.102))
        graph = always_redraw(lambda: axes.plot(
            math.sin, x_range=[0, max(0.001, angle.get_value()), 0.035], color=magenta, stroke_width=5,
        ))
        label = Text("y = sin(t)", font_size=34, color=magenta).move_to([2, -2.62, 0])
        self.play(FadeIn(title), Create(axes), Create(circle), Create(diameter), FadeIn(label), run_time=0.88)
        self.add(guide, arm, graph, point, current)
        self.play(angle.animate.set_value(limit), run_time=self.REVOLUTIONS * self.SECONDS_PER_TURN, rate_func=linear)
        self.wait(0.8)
