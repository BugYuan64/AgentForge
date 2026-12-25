"""Midpoint quadrature of x squared using increasingly fine partitions of [0, 1]."""

from manim import (
    LEFT, RIGHT, UP, DOWN, Axes, Create, FadeIn, LaggedStart, Rectangle,
    ReplacementTransform, Scene, Text, VGroup,
)


class RiemannSum(Scene):
    PARTITIONS = (2, 4, 8, 16, 32, 64)

    def construct(self):
        self.camera.background_color = "#f5efe4"
        ink, red, aqua = "#14283b", "#bd452f", "#298f8e"
        title = Text("Area under a curve", color=ink, font_size=42, weight="BOLD")
        title.to_corner(UP + LEFT, buff=0.65)
        axes = Axes(
            x_range=[0, 1.02, 0.25], y_range=[0, 1.02, 0.25], x_length=7.1, y_length=4.7,
            axis_config={"include_tip": False, "color": ink, "stroke_width": 2},
        ).move_to(LEFT * 2.5 + DOWN * 0.45)
        labels = VGroup(
            Text("0", font_size=22, color=ink).next_to(axes.c2p(0, 0), DOWN),
            Text("1", font_size=22, color=ink).next_to(axes.c2p(1, 0), DOWN),
            Text("1", font_size=22, color=ink).next_to(axes.c2p(0, 1), LEFT),
        )
        curve = axes.plot(lambda x: x**2, x_range=[0, 1], color=red, stroke_width=5)
        curve.set_z_index(3)
        rule = Text("y = x²", font_size=42, color=red).move_to(RIGHT * 4.0 + UP * 1.65)
        self.play(Create(axes), FadeIn(title), FadeIn(labels), run_time=0.75)
        self.play(Create(curve), FadeIn(rule), run_time=0.9)
        previous = None
        for count in self.PARTITIONS:
            bars = VGroup()
            total = 0
            for index in range(count):
                midpoint = (index + 0.5) / count
                height = midpoint**2
                total += height / count
                bar = Rectangle(
                    width=axes.x_axis.unit_size / count, height=axes.y_axis.unit_size * height,
                    fill_color=aqua, fill_opacity=0.62, stroke_color=ink, stroke_width=1.0,
                )
                bars.add(bar.move_to(axes.c2p(midpoint, height / 2)))
            readout = VGroup(
                Text(f"{count} rectangles", font_size=26, color=ink),
                Text(f"Area = {total:.5f}", font_size=32, color=aqua),
            ).arrange(DOWN, buff=0.36).move_to(RIGHT * 4.0)
            current = VGroup(bars, readout)
            if previous is None:
                self.play(LaggedStart(FadeIn(bars), FadeIn(readout), lag_ratio=0.3), run_time=0.7)
            else:
                self.play(ReplacementTransform(previous, current), run_time=0.8)
            previous = current
            self.wait(0.2)
        exact = Text("Exact area = 1/3", font_size=29, color=ink).move_to(RIGHT * 4 + DOWN * 1.6)
        self.play(FadeIn(exact), run_time=0.5)
        self.wait(1)
