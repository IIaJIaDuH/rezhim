#!/usr/bin/env python3
"""Совместимая команда: отрисовка из общего SVG через Node.js и Inkscape."""
import os
from pathlib import Path

os.execlp('node', 'node', str(Path(__file__).with_suffix('.mjs')))
