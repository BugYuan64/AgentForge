"""Binary search on a sorted array. Color the surviving interval at every comparison."""

from manim import (
    DOWN, UP, LEFT, Arrow, FadeIn, FadeOut, LaggedStart, RoundedRectangle,
    Scene, Text, Transform, VGroup,
)


class BinarySearch(Scene):
    VALUES = [3, 9, 11, 17, 22, 26, 31, 43, 47, 52, 69, 73, 84, 91, 96]
    TARGET = 69

    def construct(self):
        self.camera.background_color = "#101d22"
        mint, yellow = "#7de9c3", "#ffcb6f"
        title = Text("Binary search", font_size=42, weight="BOLD")
        title.to_corner(UP + LEFT, buff=0.6)
        target = Text(f"Find {self.TARGET}", font_size=32, color=yellow).to_edge(UP, buff=1.8)
        cells = VGroup()
        for value in self.VALUES:
            square = RoundedRectangle(
                width=0.73, height=0.94, corner_radius=0.12, color=mint,
                fill_color="#1f383e", fill_opacity=1, stroke_width=2,
            )
            cells.add(VGroup(square, Text(str(value), font_size=24).move_to(square)))
        cells.arrange(buff=0.085)
        if cells.width > 12.5:
            cells.scale_to_fit_width(12.5)
        self.play(FadeIn(title), FadeIn(target), run_time=0.5)
        self.play(LaggedStart(*(FadeIn(cell, shift=UP * 0.2) for cell in cells), lag_ratio=0.07))

        # Track the inclusive interval. Every discarded cell is dimmed exactly once.
        low, high = 0, len(cells) - 1
        caption = Text("Compare the middle element", font_size=29).shift(DOWN * 2)
        self.play(FadeIn(caption), run_time=0.45)
        while low <= high:
            middle = (low + high) // 2
            value = self.VALUES[middle]
            top = cells[middle].get_top()
            arrow = Arrow(top + 0.82 * UP, top + 0.1 * UP, color=yellow, buff=0)
            self.play(FadeIn(arrow), cells[middle][0].animate.set_stroke(yellow, width=5), run_time=0.33)
            if value == self.TARGET:
                result = Text(f"{value} found at index {middle}  (zero-based)", color=mint, font_size=30)
                self.play(Transform(caption, result.move_to(caption)), cells[middle][0].animate.set_fill("#16876a"))
                break
            if value < self.TARGET:
                discard = cells[low:middle + 1]
                low = middle + 1
                note = f"{value} < {self.TARGET}    Search right"
            else:
                discard = cells[middle:high + 1]
                high = middle - 1
                note = f"{value} > {self.TARGET}    Search left"
            self.play(Transform(caption, Text(note, font_size=29).move_to(caption)), run_time=0.45)
            self.play(FadeOut(arrow), discard.animate.set_opacity(0.17), run_time=0.63)
        else:
            self.play(Transform(caption, Text("Empty interval", font_size=29).move_to(caption)))
        self.wait(0.9)
