import { Hono } from "hono";
import { zValidator } from "@hono/zod-validator";
import { z } from "zod";
import { Order } from "../models/Order";
import { Product } from "../models/Product";
import { StockMovement } from "../models/StockMovement";
import { User } from "../models/User";
import { authMiddleware, adminMiddleware } from "../middleware/auth";

type Variables = { user: any };
const orders = new Hono<{ Variables: Variables }>();

// ─── CLIENT: POST /api/orders ─────────────────────────────────────────────────
// Crée une commande depuis le panier client (CartDialog)
orders.post("/", authMiddleware, zValidator("json", z.object({
  items: z.array(z.object({
    product_id:   z.string(),
    product_name: z.string(),
    quantity:     z.number().int().min(1),
    unit_price:   z.number().min(0),
  })).min(1),
  notes:              z.string().optional().default(""),
  delivery_date:      z.string().optional(),
  loyalty_points_used: z.number().int().min(0).optional().default(0),
})), async (c) => {
  const user = c.get("user") as any;
  const body = c.req.valid("json");

  // Vérifier stock pour chaque item (seulement si product_id est un ObjectId valide)
  for (const item of body.items) {
    if (!item.product_id.match(/^[a-f\d]{24}$/i)) continue; // skip legacy string IDs
    const product = await Product.findById(item.product_id);
    if (!product || !product.is_active) {
      return c.json({ success: false, error: `Produit "${item.product_name}" non disponible` }, 400);
    }
    if (product.current_stock !== undefined && product.current_stock < item.quantity) {
      return c.json({
        success: false,
        error: `Stock insuffisant pour "${item.product_name}" (dispo: ${product.current_stock})`
      }, 400);
    }
  }

  const total = body.items.reduce((s, i) => s + i.quantity * i.unit_price, 0);

  // Loyalty points: 1 point par TND dépensé
  const pointsEarned = Math.floor(total);
  const pointsUsed   = Math.min(body.loyalty_points_used || 0, user.loyaltyPoints);
  const discount     = pointsUsed * 0.01; // 1 point = 0.01 TND
  const finalTotal   = Math.max(0, total - discount);

  const order = await Order.create({
    client_id:    user._id,
    client_name:  user.name,
    client_email: user.email,
    client_phone: user.phone || "",
    items:        body.items,
    total_amount: finalTotal,
    notes:        body.notes,
    delivery_date: body.delivery_date ? new Date(body.delivery_date) : null,
    loyalty_points_earned: pointsEarned,
    loyalty_points_used:   pointsUsed,
  });

  // Déduire stock + créer mouvements (seulement pour les vrais ObjectIds)
  for (const item of body.items) {
    if (!item.product_id.match(/^[a-f\d]{24}$/i)) continue;
    await Product.findByIdAndUpdate(item.product_id, {
      $inc: { current_stock: -item.quantity }
    });
    await StockMovement.create({
      product_id: item.product_id,
      type: "out",
      quantity: item.quantity,
      note: `Commande client: ${user.name}`,
      reference: `CMD-${order._id}`,
    });
  }

  // Mettre à jour les points de fidélité du client
  const updatedUser = await User.findById(user._id);
  if (updatedUser) {
    updatedUser.loyaltyPoints = updatedUser.loyaltyPoints + pointsEarned - pointsUsed;
    if (updatedUser.loyaltyPoints < 0) updatedUser.loyaltyPoints = 0;
    (updatedUser as any).updateTier();
    await updatedUser.save();
  }

  return c.json({
    success: true,
    data: {
      order,
      loyalty_points_earned: pointsEarned,
      new_loyalty_total: updatedUser?.loyaltyPoints,
    }
  }, 201);
});

// ─── CLIENT: GET /api/orders/my ───────────────────────────────────────────────
orders.get("/my", authMiddleware, async (c) => {
  const user = c.get("user") as any;
  const data = await Order.find({ client_id: user._id }).sort({ createdAt: -1 });
  return c.json({ success: true, data });
});

// ─── ADMIN: GET /api/orders ───────────────────────────────────────────────────
orders.get("/", authMiddleware, adminMiddleware, async (c) => {
  const { status } = c.req.query();
  const filter: any = {};
  if (status) filter.status = status;

  const data = await Order.find(filter)
    .populate("client_id", "name email loyaltyPoints")
    .sort({ createdAt: -1 });

  return c.json({ success: true, data });
});

// ─── ADMIN: GET /api/orders/:id ───────────────────────────────────────────────
orders.get("/:id", authMiddleware, adminMiddleware, async (c) => {
  const order = await Order.findById(c.req.param("id"))
    .populate("client_id", "name email phone loyaltyPoints loyaltyTier");
  if (!order) return c.json({ success: false, error: "Commande non trouvée" }, 404);
  return c.json({ success: true, data: order });
});

// ─── ADMIN: PATCH /api/orders/:id/status ──────────────────────────────────────
orders.patch("/:id/status", authMiddleware, adminMiddleware, zValidator("json", z.object({
  status: z.enum(["pending","confirmed","preparing","ready","delivered","cancelled"]),
})), async (c) => {
  const order = await Order.findByIdAndUpdate(
    c.req.param("id"),
    { status: c.req.valid("json").status },
    { returnDocument: 'after' }
  );
  return c.json({ success: true, data: order });
});

export default orders;