import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { Prisma } from "@prisma/client";
import { prisma } from "../lib/prisma.js";
import { zoneForPoint, merchantsNear } from "../lib/geo.js";
import { search as searchRules, recommendations as rec } from "@liefero/shared";

/**
 * Product search and recommendations.
 *
 * Both only ever show what can actually be ordered to the given point right
 * now: products marked available, from active stores that deliver there. A
 * result someone cannot buy is worse than no result.
 */

const point = { latitude: z.coerce.number().min(-90).max(90), longitude: z.coerce.number().min(-180).max(180) };

export default async function discoveryRoutes(app: FastifyInstance) {
  /**
   * Search products by name, category or description, across every store that
   * delivers to the point — or within one store with `merchantId`.
   */
  app.get("/search", async (request) => {
    const q = z
      .object({
        ...point,
        q: z.string().trim().min(searchRules.MIN_QUERY_LENGTH).max(searchRules.MAX_QUERY_LENGTH),
        merchantId: z.string().optional(),
      })
      .parse(request.query);

    const near = await merchantsNear(q.latitude, q.longitude);
    const stores = q.merchantId ? near.filter((m) => m.id === q.merchantId) : near;
    if (stores.length === 0) return { query: q.q, results: [] };

    const distance = new Map(stores.map((m) => [m.id, Number(m.distance_km)]));
    const variants = searchRules.queryVariants(q.q);
    // The same folding as the JS side, so "kase" finds "Käse" in the database
    // and not only in the ranking. ILIKE metacharacters in the query are
    // escaped: a search for "50%" must not match everything.
    const patterns = variants.map((v) => `%${v.replace(/[\\%_]/g, (c) => `\\${c}`)}%`);
    const folded = (column: Prisma.Sql) =>
      Prisma.sql`replace(translate(lower(${column}), ${searchRules.FOLD_FROM}, ${searchRules.FOLD_TO}), 'ß', 'ss')`;
    const anyMatch = (column: Prisma.Sql) =>
      Prisma.join(patterns.map((p) => Prisma.sql`${folded(column)} LIKE ${p}`), " OR ");

    const rows = await prisma.$queryRaw<
      {
        id: string; name: string; description: string | null; price: number; imageUrl: string | null;
        merchantId: string; categoryName: string | null; minimumAge: number | null; allergenDataComplete: boolean;
      }[]
    >`
      SELECT p.id, p.name, p.description, p.price, p."imageUrl", p."merchantId", c.name AS "categoryName",
             p."minimumAge", p."allergenDataComplete"
      FROM "Product" p
      LEFT JOIN "Category" c ON c.id = p."categoryId"
      WHERE p."isAvailable" = true
        AND p."merchantId" IN (${Prisma.join(stores.map((m) => m.id))})
        AND ((${anyMatch(Prisma.sql`p.name`)})
          OR (${anyMatch(Prisma.sql`coalesce(c.name, '')`)})
          OR (${anyMatch(Prisma.sql`coalesce(p.description, '')`)}))
      LIMIT 400
    `;

    const ranked = searchRules.rankResults(
      rows.map((r) => ({ ...r, productId: r.id, distanceKm: distance.get(r.merchantId) ?? 99 })),
      q.q,
    );
    const merchants = await prisma.merchant.findMany({
      where: { id: { in: [...new Set(ranked.map((r) => r.merchantId))] } },
      select: { id: true, slug: true, name: true, type: true },
    });

    return {
      query: q.q,
      results: ranked.map((r) => ({
        productId: r.productId,
        name: r.name,
        price: r.price,
        imageUrl: r.imageUrl,
        category: r.categoryName,
        minimumAge: r.minimumAge,
        // Food without complete allergen data cannot be sold (LMIV); it is
        // shown, so the shop's listing is not mysteriously empty, but marked.
        sellable: r.allergenDataComplete,
        merchant: merchants.find((m) => m.id === r.merchantId) ?? null,
        distanceKm: Math.round(r.distanceKm * 10) / 10,
      })),
    };
  });

  /** What drives recommendations, and how to change it (DSA Art. 27). */
  app.get("/recommendations/about", async () => ({ mainParameters: rec.MAIN_PARAMETERS }));

  app.get("/me/recommendations", { preHandler: app.requireActor("CUSTOMER") }, async (request) => {
    const q = z.object(point).parse(request.query);
    const userId = request.userId!;

    const [user, zone, near] = await Promise.all([
      prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { personalisedRecommendations: true } }),
      zoneForPoint(q.latitude, q.longitude),
      merchantsNear(q.latitude, q.longitude),
    ]);
    if (!zone || near.length === 0) {
      return { personalised: user.personalisedRecommendations, orderAgain: [], popularNearby: [], yourStores: [], mainParameters: rec.MAIN_PARAMETERS };
    }
    const storeIds = near.map((m) => m.id);
    const now = Date.now();
    const since = new Date(now - 30 * 86_400_000);

    const [history, popularity] = await Promise.all([
      user.personalisedRecommendations
        ? prisma.orderItem.findMany({
            where: {
              quantity: { gt: 0 },
              // Butler lines have no catalogue product to recommend.
              productId: { not: null },
              order: { userId, status: { in: ["DELIVERED", "SETTLED"] }, deliveredAt: { gte: new Date(now - 365 * 86_400_000) } },
            },
            select: { productId: true, merchantId: true, orderId: true, order: { select: { merchantId: true, deliveredAt: true } } },
            take: 2000,
          }).then((rows) => rows.flatMap((r) => (r.productId ? [{ ...r, productId: r.productId }] : [])))
        : Promise.resolve([]),
      // Everyone's orders in this zone, counted per product: aggregate only.
      prisma.$queryRaw<{ productId: string; merchantId: string; orders: number }[]>`
        SELECT oi."productId", p."merchantId", COUNT(DISTINCT oi."orderId")::int AS orders
        FROM "OrderItem" oi
        JOIN "Order" o ON o.id = oi."orderId"
        JOIN "Product" p ON p.id = oi."productId"
        WHERE o.status IN ('DELIVERED', 'SETTLED')
          AND o."deliveredAt" >= ${since}
          AND p."merchantId" IN (${Prisma.join(storeIds)})
        GROUP BY oi."productId", p."merchantId"
        ORDER BY orders DESC
        LIMIT 200
      `,
    ]);

    const candidateIds = [...new Set([...history.map((h) => h.productId), ...popularity.map((p) => p.productId)])];
    const available = await prisma.product.findMany({
      where: { id: { in: candidateIds }, isAvailable: true, merchantId: { in: storeIds } },
      select: { id: true, merchantId: true, name: true, price: true, imageUrl: true },
    });

    const result = rec.recommend({
      history: history.map((h) => ({
        productId: h.productId,
        merchantId: h.merchantId ?? h.order.merchantId ?? "",
        orderId: h.orderId,
        at: h.order.deliveredAt?.getTime() ?? now,
      })),
      available: available.map((p) => ({ productId: p.id, merchantId: p.merchantId })),
      popularity,
      personalised: user.personalisedRecommendations,
      now,
    });

    const merchants = await prisma.merchant.findMany({
      where: { id: { in: [...new Set([...result.yourStores.map((s) => s.merchantId), ...available.map((p) => p.merchantId)])] } },
      select: { id: true, slug: true, name: true, logoUrl: true },
    });
    const product = (id: string) => available.find((p) => p.id === id)!;
    const present = (items: rec.Recommended[]) =>
      items.map((r) => ({
        productId: r.productId,
        name: product(r.productId).name,
        price: product(r.productId).price,
        imageUrl: product(r.productId).imageUrl,
        merchant: merchants.find((m) => m.id === r.merchantId) ?? null,
        // Why this is here, in words (DSA Art. 27).
        reason: rec.explainReason(r.reason),
      }));

    return {
      personalised: user.personalisedRecommendations,
      orderAgain: present(result.orderAgain),
      popularNearby: present(result.popularNearby),
      yourStores: result.yourStores
        .filter((s) => storeIds.includes(s.merchantId))
        .map((s) => merchants.find((m) => m.id === s.merchantId))
        .filter(Boolean),
      mainParameters: rec.MAIN_PARAMETERS,
    };
  });

  /** The customer's switch for personal recommendations (GDPR Art. 21, DSA Art. 27). */
  app.patch("/me/preferences", { preHandler: app.requireActor("CUSTOMER") }, async (request) => {
    const body = z.object({ personalisedRecommendations: z.boolean() }).parse(request.body);
    const user = await prisma.user.update({
      where: { id: request.userId! },
      data: { personalisedRecommendations: body.personalisedRecommendations },
      select: { personalisedRecommendations: true },
    });
    return user;
  });
}
