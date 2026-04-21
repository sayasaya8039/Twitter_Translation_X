#!/usr/bin/env python3
"""
Generate smux app icon based on Subframe MCP design (Variation 1: Clean Bold S).
Design: Hyper3-inspired with gradient border, black interior, white "S" + "_"
"""

import math
from PIL import Image, ImageDraw, ImageFont


def create_gradient(size: int, colors: list[tuple[int, int, int]], angle_deg: float = 135) -> Image.Image:
    """Create a linear gradient image."""
    img = Image.new("RGBA", (size, size))
    angle = math.radians(angle_deg)
    cos_a, sin_a = math.cos(angle), math.sin(angle)

    for y in range(size):
        for x in range(size):
            # Project onto gradient axis
            t = ((x - size / 2) * cos_a + (y - size / 2) * sin_a) / (size * 0.7071) + 0.5
            t = max(0.0, min(1.0, t))

            if t < 0.5:
                ratio = t * 2
                r = int(colors[0][0] + (colors[1][0] - colors[0][0]) * ratio)
                g = int(colors[0][1] + (colors[1][1] - colors[0][1]) * ratio)
                b = int(colors[0][2] + (colors[1][2] - colors[0][2]) * ratio)
            else:
                ratio = (t - 0.5) * 2
                r = int(colors[1][0] + (colors[2][0] - colors[1][0]) * ratio)
                g = int(colors[1][1] + (colors[2][1] - colors[1][1]) * ratio)
                b = int(colors[1][2] + (colors[2][2] - colors[1][2]) * ratio)

            img.putpixel((x, y), (r, g, b, 255))

    return img


def rounded_rect_mask(size: int, radius: int) -> Image.Image:
    """Create a rounded rectangle mask."""
    mask = Image.new("L", (size, size), 0)
    draw = ImageDraw.Draw(mask)
    draw.rounded_rectangle([0, 0, size - 1, size - 1], radius=radius, fill=255)
    return mask


def generate_icon(target_size: int) -> Image.Image:
    """Generate a single icon at the specified size."""
    # Work at 4x resolution for anti-aliasing, then downscale
    work_size = max(target_size * 4, 512)

    # Design proportions (from Subframe Variation 1)
    border_ratio = 0.078  # ~40/512
    outer_radius_ratio = 0.22  # ~112/512
    inner_radius_ratio = 0.167  # ~72/432

    border_width = max(int(work_size * border_ratio), 2)
    outer_radius = int(work_size * outer_radius_ratio)
    inner_size = work_size - border_width * 2
    inner_radius = int(inner_size * inner_radius_ratio)

    # Step 1: Gradient background (outer rounded rect)
    gradient_colors = [
        (0xFF, 0x6B, 0x9D),  # Pink
        (0xFF, 0x9A, 0x56),  # Orange
        (0xFF, 0xD9, 0x3D),  # Yellow
    ]
    gradient = create_gradient(work_size, gradient_colors, angle_deg=135)
    outer_mask = rounded_rect_mask(work_size, outer_radius)

    # Apply outer rounded rect
    canvas = Image.new("RGBA", (work_size, work_size), (0, 0, 0, 0))
    canvas.paste(gradient, (0, 0), outer_mask)

    # Step 2: Black interior (inner rounded rect)
    inner_img = Image.new("RGBA", (inner_size, inner_size), (10, 10, 10, 255))
    inner_mask = rounded_rect_mask(inner_size, inner_radius)
    canvas.paste(inner_img, (border_width, border_width), inner_mask)

    # Step 3: Draw "S" and "_" text
    draw = ImageDraw.Draw(canvas)

    # Try to find a bold font
    font_candidates = [
        "C:/Windows/Fonts/arialbd.ttf",     # Arial Bold
        "C:/Windows/Fonts/segoeui.ttf",      # Segoe UI
        "C:/Windows/Fonts/calibrib.ttf",     # Calibri Bold
        "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
        "/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf",
    ]

    s_font_size = int(work_size * 0.66)  # ~340/512
    underscore_font_size = int(work_size * 0.23)  # ~120/512

    s_font = None
    for font_path in font_candidates:
        try:
            s_font = ImageFont.truetype(font_path, s_font_size)
            break
        except (OSError, IOError):
            continue

    if s_font is None:
        s_font = ImageFont.load_default()

    u_font = None
    for font_path in font_candidates:
        try:
            u_font = ImageFont.truetype(font_path, underscore_font_size)
            break
        except (OSError, IOError):
            continue

    if u_font is None:
        u_font = ImageFont.load_default()

    # Position "S" — upper-left area
    s_x = int(work_size * 0.14)  # ~72/512
    s_y = int(work_size * 0.06)  # ~32/512

    # Position "_" — lower-right area
    u_x = int(work_size * 0.60)
    u_y = int(work_size * 0.62)

    draw.text((s_x, s_y), "S", fill=(255, 255, 255, 255), font=s_font)
    draw.text((u_x, u_y), "_", fill=(255, 255, 255, 255), font=u_font)

    # Step 4: Downscale with high-quality anti-aliasing
    if work_size != target_size:
        canvas = canvas.resize((target_size, target_size), Image.LANCZOS)

    return canvas


def main():
    import os
    import sys

    output_dir = os.path.join(os.path.dirname(__file__), "..", "assets")
    os.makedirs(output_dir, exist_ok=True)

    # Generate individual PNGs for each size
    sizes = [16, 32, 48, 64, 128, 256]
    images = []

    for size in sizes:
        print(f"Generating {size}x{size} icon...")
        img = generate_icon(size)
        png_path = os.path.join(output_dir, f"icon_{size}.png")
        img.save(png_path, "PNG")
        images.append(img)
        print(f"  Saved: {png_path}")

    # Generate .ico file with all sizes
    ico_path = os.path.join(output_dir, "smux.ico")
    # The first image is the default, but we include all sizes
    images[0].save(
        ico_path,
        format="ICO",
        sizes=[(s, s) for s in sizes],
        append_images=images[1:],
    )
    print(f"\nSaved multi-resolution ICO: {ico_path}")

    # Also save a large 512px reference PNG
    print("Generating 512x512 reference...")
    ref_img = generate_icon(512)
    ref_path = os.path.join(output_dir, "icon_512.png")
    ref_img.save(ref_path, "PNG")
    print(f"  Saved: {ref_path}")

    print("\nDone! Icon files generated in assets/")


if __name__ == "__main__":
    main()
