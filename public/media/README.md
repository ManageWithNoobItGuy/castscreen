# Idle-screen artwork (optional)

Put your event's logo here; the big screen shows it whenever nothing is being cast.

| File | Used for |
|---|---|
| `brand.mp4` | "วิดีโอ" (video) idle mode. MP4/H.264, plays muted and looped. |
| `brand.jpg` | "ภาพนิ่ง" (still image) idle mode. Shown whole, on a blurred copy of itself. |

The names are fixed: the display page loads `/media/brand.mp4` and `/media/brand.jpg`.
If a file is missing, the page falls back to the plain sky idle screen by itself.
Reload the display page after replacing a file.

These files are git-ignored so your event artwork never ends up in the repository.
