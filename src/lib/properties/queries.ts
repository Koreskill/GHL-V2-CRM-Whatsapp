import { and, desc, eq, inArray, ne, notInArray, or } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { getDb } from "@/db";
import { networkMembers, networkPropertyListings, networks, organizations, properties } from "@/db/schema";

type PropertyInsert = typeof properties.$inferInsert;
export type Property = typeof properties.$inferSelect;
export type NetworkListing = typeof networkPropertyListings.$inferSelect;

// Solo estos campos son compartibles en la red. address_full, internal_notes, documents
// y owner_contact_id NUNCA se proyectan: quedan privados del tenant dueño.
function shareableFrom(p: Property) {
  return {
    operation: p.operation,
    propertyType: p.propertyType,
    price: p.price,
    currency: p.currency,
    zone: p.zone,
    city: p.city,
    lat: p.lat,
    lng: p.lng,
    bedrooms: p.bedrooms,
    bathrooms: p.bathrooms,
    areaM2: p.areaM2,
    features: p.features,
    photos: p.photos,
  };
}

export type PropertyFilters = {
  status?: Property["status"];
  operation?: Property["operation"];
  propertyType?: Property["propertyType"];
  limit?: number;
};

export async function listProperties(orgId: string, filters: PropertyFilters = {}) {
  const where = [eq(properties.organizationId, orgId)];
  if (filters.status) where.push(eq(properties.status, filters.status));
  if (filters.operation) where.push(eq(properties.operation, filters.operation));
  if (filters.propertyType) where.push(eq(properties.propertyType, filters.propertyType));
  return getDb()
    .select()
    .from(properties)
    .where(and(...where))
    .orderBy(desc(properties.updatedAt))
    .limit(filters.limit ?? 200);
}

export async function getProperty(id: string, orgId: string): Promise<Property | null> {
  const [row] = await getDb()
    .select()
    .from(properties)
    .where(and(eq(properties.id, id), eq(properties.organizationId, orgId)));
  return row ?? null;
}

// El tenant es del servidor: nunca se confía en un organizationId que venga del cliente.
export async function createProperty(
  orgId: string,
  input: Omit<PropertyInsert, "id" | "organizationId" | "createdAt" | "updatedAt">,
): Promise<Property> {
  const [row] = await getDb()
    .insert(properties)
    .values({ ...input, organizationId: orgId })
    .returning();
  return row;
}

export async function updateProperty(
  id: string,
  orgId: string,
  input: Partial<Omit<PropertyInsert, "id" | "organizationId" | "createdAt" | "updatedAt">>,
): Promise<Property | null> {
  const [row] = await getDb()
    .update(properties)
    .set(input)
    .where(and(eq(properties.id, id), eq(properties.organizationId, orgId)))
    .returning();
  return row ?? null;
}

export type PublishInput = {
  commercialDescription?: string | null;
  presentationLink?: string | null;
  collaborationTerms?: Record<string, unknown>;
};

export type PublishResult =
  | { ok: true; listing: NetworkListing }
  | { ok: false; error: "property_not_found" | "not_network_member" };

// Publicar en la red = crear/actualizar la proyección compartible, NO abrir acceso a la propiedad.
// owner_organization_id queda fijo en el tenant dueño.
export async function publishToNetwork(
  orgId: string,
  propertyId: string,
  networkId: string,
  input: PublishInput = {},
): Promise<PublishResult> {
  const db = getDb();
  const property = await getProperty(propertyId, orgId);
  if (!property) return { ok: false, error: "property_not_found" };

  const [member] = await db
    .select({ id: networkMembers.id })
    .from(networkMembers)
    .where(
      and(
        eq(networkMembers.networkId, networkId),
        eq(networkMembers.organizationId, orgId),
        eq(networkMembers.status, "activa"),
      ),
    );
  if (!member) return { ok: false, error: "not_network_member" };

  const shared = shareableFrom(property);
  const availability = property.status === "disponible" ? "disponible" : property.status;
  const description = input.commercialDescription ?? property.description ?? null;
  const [listing] = await db
    .insert(networkPropertyListings)
    .values({
      networkId,
      propertyId,
      ownerOrganizationId: orgId,
      ...shared,
      commercialDescription: description,
      presentationLink: input.presentationLink ?? null,
      collaborationTerms: input.collaborationTerms ?? {},
      availability,
      status: "publicada",
      publishedAt: new Date(),
    })
    .onConflictDoUpdate({
      target: [networkPropertyListings.networkId, networkPropertyListings.propertyId],
      set: {
        ...shared,
        commercialDescription: description,
        ...(input.presentationLink !== undefined ? { presentationLink: input.presentationLink } : {}),
        ...(input.collaborationTerms !== undefined ? { collaborationTerms: input.collaborationTerms } : {}),
        availability,
        status: "publicada",
        updatedAt: new Date(),
      },
    })
    .returning();
  return { ok: true, listing };
}

// Retirar de la red: no se borra la fila (las presentaciones pueden referenciarla), se marca retirada.
export async function unpublishFromNetwork(orgId: string, propertyId: string, networkId: string) {
  await getDb()
    .update(networkPropertyListings)
    .set({ status: "retirada", updatedAt: new Date() })
    .where(
      and(
        eq(networkPropertyListings.networkId, networkId),
        eq(networkPropertyListings.propertyId, propertyId),
        eq(networkPropertyListings.ownerOrganizationId, orgId),
      ),
    );
}

export type NetworkOffer = NetworkListing & {
  /** Título comercial de la propiedad de origen (la proyección no lo copia). */
  title: string | null;
  /** Código de la propiedad en la dueña (el de su web o su hoja): el bot lo reconoce si el interesado lo nombra. */
  ownerCode: string | null;
  ownerName: string;
  networkName: string;
};

/**
 * Lo que una inmobiliaria puede OFRECER de la red: publicaciones de OTRAS inmobiliarias, en redes donde
 * las dos son miembros activos, con la dueña activa y la propiedad disponible o reservada. La usan la
 * pestaña Red de Propiedades y el bot (herramienta `buscar_en_red`). Lleva el nombre de la dueña: sin
 * eso el asesor no sabe con quién coordinar (auditoría H-03).
 */
export async function listNetworkOffers(orgId: string, limit = 300, opts: { unavailable?: boolean } = {}): Promise<NetworkOffer[]> {
  // `unavailable`: lo contrario (retiradas, pausadas, vendidas o alquiladas). Solo sirve de punto de partida para
  // buscar parecidas cuando alguien pregunta por una de ellas; nunca se ofrece.
  const me = alias(networkMembers, "me");
  const owner = alias(networkMembers, "owner");
  const offerable = ["disponible", "reservada"];
  const rows = await getDb()
    .select({ listing: networkPropertyListings, title: properties.title, ownerCode: properties.externalId, ownerName: organizations.name, networkName: networks.name })
    .from(networkPropertyListings)
    .innerJoin(networks, and(eq(networks.id, networkPropertyListings.networkId), eq(networks.status, "activa")))
    .innerJoin(me, and(eq(me.networkId, networkPropertyListings.networkId), eq(me.organizationId, orgId), eq(me.status, "activa")))
    .innerJoin(
      owner,
      and(eq(owner.networkId, networkPropertyListings.networkId), eq(owner.organizationId, networkPropertyListings.ownerOrganizationId), eq(owner.status, "activa")),
    )
    .innerJoin(organizations, and(eq(organizations.id, networkPropertyListings.ownerOrganizationId), eq(organizations.status, "activa")))
    .innerJoin(properties, and(eq(properties.id, networkPropertyListings.propertyId), eq(properties.organizationId, networkPropertyListings.ownerOrganizationId)))
    .where(
      opts.unavailable
        ? and(
            ne(networkPropertyListings.ownerOrganizationId, orgId),
            or(
              ne(networkPropertyListings.status, "publicada"),
              notInArray(networkPropertyListings.availability, offerable),
              notInArray(properties.status, offerable as Property["status"][]),
            ),
          )
        : and(
            eq(networkPropertyListings.status, "publicada"),
            inArray(networkPropertyListings.availability, offerable),
            inArray(properties.status, offerable as Property["status"][]),
            ne(networkPropertyListings.ownerOrganizationId, orgId),
          ),
    )
    .orderBy(desc(networkPropertyListings.publishedAt))
    .limit(limit);
  return rows.map((r) => ({ ...r.listing, title: r.title, ownerCode: r.ownerCode, ownerName: r.ownerName, networkName: r.networkName }));
}

// Catálogo de red visible para una inmobiliaria: las publicaciones activas de las redes donde
// es miembro activo, con la dueña activa en esa red y su organización activa (como `listNetworkOffers`).
// Es la fuente del motor de matching (Fase 5). No expone datos privados.
export async function listNetworkCatalog(
  orgId: string,
  filters: { operation?: Property["operation"]; propertyType?: Property["propertyType"]; limit?: number } = {},
): Promise<NetworkListing[]> {
  const db = getDb();
  const memberships = await db
    .select({ networkId: networkMembers.networkId })
    .from(networkMembers)
    .where(and(eq(networkMembers.organizationId, orgId), eq(networkMembers.status, "activa")));
  const networkIds = memberships.map((m) => m.networkId);
  if (networkIds.length === 0) return [];

  const where = [
    inArray(networkPropertyListings.networkId, networkIds),
    eq(networkPropertyListings.status, "publicada"),
  ];
  if (filters.operation) where.push(eq(networkPropertyListings.operation, filters.operation));
  if (filters.propertyType) where.push(eq(networkPropertyListings.propertyType, filters.propertyType));

  const owner = alias(networkMembers, "owner");
  const rows = await db
    .select({ listing: networkPropertyListings })
    .from(networkPropertyListings)
    .innerJoin(
      owner,
      and(eq(owner.networkId, networkPropertyListings.networkId), eq(owner.organizationId, networkPropertyListings.ownerOrganizationId), eq(owner.status, "activa")),
    )
    .innerJoin(organizations, and(eq(organizations.id, networkPropertyListings.ownerOrganizationId), eq(organizations.status, "activa")))
    .where(and(...where))
    .orderBy(desc(networkPropertyListings.publishedAt))
    .limit(filters.limit ?? 200);
  return rows.map((r) => r.listing);
}
