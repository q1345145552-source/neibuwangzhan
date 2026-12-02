import { NextRequest } from "next/server";
import { commerceResponse } from "@/lib/commerce-api";
import { readSaleForViewer } from "@/lib/commerce-order-access";
export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  return commerceResponse(req,["client","admin","employee"],async (actor,db) => readSaleForViewer(db,actor,(await params).id));
}

