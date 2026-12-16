"""Normalize scores to probabilities, then vary temperature with a fixed set of logits."""

import math

from manim import (
    DOWN, LEFT, RIGHT, UP, FadeIn, Rectangle, Scene, Text, Transform, VGroup,
)


class Softmax(Scene):
    LOGITS = (2.4, 1.5, 0.3, -0.8)
    TEMPERATURES = (2.0, 1.0, 0.5, 0.25)

    def construct(self):
        self.camera.background_color = "#171623"
        lavender, aqua, ink = "#bdaaff", "#66e0ce", "#363349"
        title = Text("Softmax temperature", font_size=41, weight="BOLD")
        title.to_corner(UP + LEFT, buff=0.64)
        labels = VGroup(
            Text("Logit", font_size=25, color=lavender).move_to(LEFT * 5.55 + UP * 1.92),
            Text("Probability", font_size=25, color=aqua).move_to(RIGHT * 4.93 + UP * 1.92),
        )
        origin = LEFT * 4.45
        for index, score in enumerate(self.LOGITS):
            pos = origin + UP * (1.05 - 1.04 * index)
            track = Rectangle(width=8, height=0.55, fill_color=ink, fill_opacity=1, stroke_width=0)
            labels.add(track.move_to(pos, aligned_edge=LEFT))
            labels.add(Text(f"{score:.1f}", font_size=28).move_to(pos + LEFT * 1.1))
        self.play(FadeIn(title), FadeIn(labels), run_time=0.76)

        def distribution(temperature):
            # Center logits before exponentiation to keep probabilities stable.
            weights = [math.exp((z - max(self.LOGITS)) / temperature) for z in self.LOGITS]
            total = sum(weights)
            temp = Text(f"T = {temperature:g}", font_size=35, color=lavender).move_to(UP * 1.95)
            bars, numbers = VGroup(), VGroup()
            for index, weight in enumerate(weights):
                probability = weight / total
                pos = origin + UP * (1.05 - 1.04 * index)
                bar = Rectangle(width=8 * probability, height=0.55, fill_color=aqua, fill_opacity=1, stroke_width=0)
                bars.add(bar.move_to(pos, aligned_edge=LEFT))
                numbers.add(Text(f"{probability:.1%}", font_size=28).move_to(pos + RIGHT * 9.38))
            return temp, bars, numbers

        temp, bars, numbers = distribution(self.TEMPERATURES[0])
        self.play(FadeIn(temp), FadeIn(bars), FadeIn(numbers), run_time=0.67)
        for value in self.TEMPERATURES[1:]:
            self.wait(0.45)
            self.remove(temp, numbers)
            temp, target, numbers = distribution(value)
            self.add(temp)
            self.play(Transform(bars, target), FadeIn(numbers), run_time=1.05)
        caption = Text("Lower T concentrates probability on the largest logit", font_size=25, color=aqua)
        self.play(FadeIn(caption.to_edge(DOWN, buff=0.5)), run_time=0.6)
        self.wait(1)
