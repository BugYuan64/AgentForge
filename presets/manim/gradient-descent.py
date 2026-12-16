"""A one-dimensional optimizer with an explicit tangent, iterate and loss readout."""

from manim import (
    Axes, Create, Dot, FadeIn, FadeOut, Line, MoveAlongPath, Scene, Text,
    UP, DOWN, LEFT, RIGHT, VGroup,
)


class GradientDescent(Scene):
    START = 3.4
    RATE = 0.20
    STEPS = 6

    def construct(self):
        self.camera.background_color = "#101a2b"
        mint, gold, ivory = "#5ae6be", "#ffcf76", "#ecf2fc"
        title = Text("Gradient descent", font_size=41, weight="BOLD", color=ivory)
        title.to_corner(UP + LEFT, buff=0.65)
        axes = Axes(
            x_range=[-4, 4, 1], y_range=[0, 15, 3], x_length=8, y_length=5,
            axis_config={"include_tip": False, "color": "#697e9b", "stroke_width": 2},
        ).move_to(LEFT * 2.05 + DOWN * 0.38)

        def loss(x):
            return x * x

        def readout(step, x):
            return VGroup(
                Text(f"Step {step}", font_size=28, color=mint),
                Text(f"x = {x:.3f}", font_size=30, color=ivory),
                Text(f"Loss = {loss(x):.3f}", font_size=30, color=gold),
            ).arrange(DOWN, aligned_edge=LEFT, buff=0.3).move_to(RIGHT * 4.25 + DOWN * 0.85)

        equation = VGroup(
            Text("Loss = x²", font_size=35, color=ivory),
            Text(f"Learning rate = {self.RATE:.2f}", font_size=23, color="#a4b6cd"),
        ).arrange(DOWN, buff=0.23).move_to(RIGHT * 4.25 + UP * 1.48)
        curve = axes.plot(loss, x_range=[-3.8, 3.8], color=mint, stroke_width=5)
        x = self.START
        marker = Dot(axes.c2p(x, loss(x)), color=gold, radius=0.13).set_z_index(4)
        stats = readout(0, x)
        self.play(FadeIn(title), Create(axes), FadeIn(equation), run_time=0.6)
        self.play(Create(curve), FadeIn(marker), FadeIn(stats), run_time=0.84)

        # Draw the true derivative line in graph coordinates before each step.
        for step in range(1, self.STEPS + 1):
            gradient = 2 * x
            left, right = max(-4, x - 0.87), min(4, x + 0.4)
            tangent = Line(
                axes.c2p(left, loss(x) + gradient * (left - x)),
                axes.c2p(right, loss(x) + gradient * (right - x)),
                color=gold, stroke_width=4,
            )
            self.add(Dot(marker.get_center(), color="#958768", radius=0.065))
            self.play(Create(tangent), run_time=0.27)
            next_x = x - self.RATE * gradient
            route = axes.plot(loss, x_range=[next_x, x, (x - next_x) / 40]).reverse_points()
            self.play(MoveAlongPath(marker, route), FadeOut(tangent), run_time=0.62)
            self.remove(stats)
            stats = readout(step, next_x)
            self.add(stats)
            x = next_x
        self.wait(0.9)
