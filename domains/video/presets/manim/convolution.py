"""Slide a tiny symmetric kernel across an image with stride one and no padding."""

from manim import (
    LEFT, RIGHT, UP, DOWN, FadeIn, RoundedRectangle, Scene, Square,
    Text, Transform, VGroup,
)


class Convolution(Scene):
    IMAGE = ((1, 2, 0, 1), (0, 1, 2, 1), (1, 0, 2, 0), (2, 1, 0, 1))
    KERNEL = ((1, 0), (0, 1))
    CELL = 0.92

    def construct(self):
        self.camera.background_color = "#131d30"
        aqua, yellow = "#61e4d4", "#ffd27b"
        title = Text("Sliding convolution", weight="BOLD", font_size=41)
        title.to_corner(UP + LEFT, buff=0.62)

        def matrix(values, x, label, color):
            grid = VGroup()
            for row in values:
                cells = VGroup()
                for number in row:
                    square = Square(side_length=self.CELL, color="#516181", stroke_width=2)
                    cells.add(VGroup(square, Text(str(number), font_size=27, color=color)))
                grid.add(cells.arrange(RIGHT, buff=0))
            grid.arrange(DOWN, buff=0).move_to([x, -0.19, 0])
            caption = Text(label, font_size=25, color=color).move_to([x, 2.13, 0])
            self.play(FadeIn(grid), FadeIn(caption), run_time=0.42)
            return grid

        self.play(FadeIn(title), run_time=0.45)
        size = len(self.IMAGE) - len(self.KERNEL) + 1
        source = matrix(self.IMAGE, -4.28, "Input", "#e7efff")
        matrix(self.KERNEL, 0.28, "Kernel", aqua)
        output = matrix([["·"] * size for _ in range(size)], 4.49, "Output", yellow)
        side = self.CELL * len(self.KERNEL)
        window = RoundedRectangle(
            width=side, height=side, corner_radius=0.07, color=aqua, stroke_width=5,
            fill_color=aqua, fill_opacity=0.13,
        )
        window.move_to(source[0][0].get_corner(UP + LEFT), aligned_edge=UP + LEFT)
        note = Text("Stride 1, no padding", font_size=28).move_to(DOWN * 2.94)
        self.play(FadeIn(window), FadeIn(note), run_time=0.4)

        # Discard zero terms from the caption, retaining all kernel contributions in the sum.
        for row in range(size):
            for col in range(size):
                terms = [
                    self.IMAGE[row + i][col + j] * weight
                    for i, weights in enumerate(self.KERNEL) for j, weight in enumerate(weights) if weight
                ]
                value = sum(terms)
                corner = source[row][col].get_corner(UP + LEFT)
                equation = Text(" + ".join(map(str, terms)) + f" = {value}", color=aqua, font_size=29)
                self.play(
                    window.animate.move_to(corner, aligned_edge=UP + LEFT),
                    Transform(note, equation.move_to(note)), run_time=0.32,
                )
                result = Text(str(value), font_size=28, color=yellow).move_to(output[row][col])
                self.play(Transform(output[row][col][1], result), run_time=0.32)
        self.wait(1)
