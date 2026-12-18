// freee から受け取るデータの形。
//
// 番頭は freee に直接つながない。freee の読み書きは freee 公式 MCP
// (https://mcp.freee.co.jp/mcp) が担当し、エージェントが取ってきた取引を
// そのまま番頭の道具に渡す。ここはその「渡される側」の型だけを置く。
//
// 公式 MCP が返す /api/1/deals の 1 件をそのまま入れられるよう、必須は
// issue_date と amount だけにして、他は任意にしている。

export interface DealDetailInput {
  description?: string | null;
  [key: string]: unknown;
}

export interface DealInput {
  id?: number | string;
  issue_date: string; // YYYY-MM-DD
  amount: number;
  type?: string;
  status?: string;
  partner_id?: number | null;
  partner_name?: string | null;
  ref_number?: string | null;
  description?: string | null;
  memo?: string | null;
  details?: DealDetailInput[] | null;
  [key: string]: unknown;
}

export interface NightlyCompanyInput {
  company_id: number;
  company_name?: string;
  /** freee 公式 MCP で取った取引（/api/1/deals の deals 配列） */
  deals: DealInput[];
  /**
   * 取引先マスタの名前一覧（/api/1/partners の name）。
   * 渡すと、マスタに無い取引先を「新規取引先」として要確認に回す。
   * 省略すると新規取引先の判定はしない（結果の partner_check が 'skipped' になる）。
   */
  known_partners?: string[];
}

/**
 * 取引の摘要を取り出す。freee の /deals は摘要が明細側（details[0].description）に
 * 入っていることが多いので、順に探す。
 */
export function extractDealMemo(deal: DealInput): string {
  return (
    deal.memo
    || deal.description
    || deal.details?.[0]?.description
    || deal.ref_number
    || ''
  );
}
