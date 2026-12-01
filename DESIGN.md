# Design: shipping label on kraft

The page should feel like it was printed on a warehouse floor.

- **Ground:** kraft cardboard (`#c9a878`), with fiber texture from layered CSS gradients. The nav is a strip of packing tape.
- **Surfaces:** white label stock (`#fffdf8`), 2.5-3px black borders, hard offset shadows on buttons (4px 4px 0), and small radii (4-6px).
- **Type:** Arial Black for display (uppercase, tight tracking), Courier New for label fields and data, and system sans for body text.
- **Accent:** one rubber-stamp red (`#c8281e`), used only for problems: stamps, high-severity tags, and money at risk. Amber marks medium issues and green marks resolved ones.
- **Signature elements:** the hero shipping label with a barcode and a "NOT SHIPPED" stamp; a stat strip styled as a packing slip; the n8n diagram as a conveyor belt with a moving dashed line.
- **Motion:** only the conveyor line moves, and it stops when the user prefers reduced motion.
