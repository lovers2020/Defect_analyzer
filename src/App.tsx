/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { useState, useEffect, useMemo } from "react";
import * as xlsx from "xlsx";
import { DefectData, RawColumn, RawRow, SearchFilters } from "@/src/types";
import { Dashboard } from "@/src/components/Dashboard";
import { emptyFilters, matchesFilters, matchesRawSearch } from "@/src/lib/search";
import { getLotRates } from "@/src/lib/lotRates";
import { getFamilyDetails } from "@/src/lib/familyDetails";
import { defaultWorkbook, workbookEndpoint, workbookType } from "@/src/lib/workbook";

export default function App() {
  const [data, setData] = useState<DefectData[]>([]);
  const [filters, setFilters] = useState<SearchFilters>({ ...emptyFilters });
  const [activeTab, setActiveTab] = useState<"analysis" | "family" | "lot" | "raw">("analysis");
  const [detailFamily, setDetailFamily] = useState("");
  const [rawRows, setRawRows] = useState<RawRow[]>([]);
  const [rawColumns, setRawColumns] = useState<RawColumn[]>([]);
  const [sheetName, setSheetName] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [workbook, setWorkbook] = useState<typeof defaultWorkbook | null>(null);
  const [completionAvailable, setCompletionAvailable] = useState(false);
  const [rawQuery, setRawQuery] = useState("");

  useEffect(() => {
    let cancelled = false;
    const loadDefaultData = async () => {
      setLoading(true);
      try {
        let selectedWorkbook = defaultWorkbook;
        let response = await fetch(workbookEndpoint, { cache: "no-store" });
        if (import.meta.env.DEV && !response.headers.get("content-type")?.includes(workbookType)) {
          const localConfig = await fetch("/local-workbooks/current.json", { cache: "no-store" });
          if (localConfig.ok && localConfig.headers.get("content-type")?.includes("application/json")) {
            const { name } = await localConfig.json();
            if (typeof name === "string" && name.toLowerCase().endsWith(".xlsx")) {
              selectedWorkbook = { name, path: `/local-workbooks/${encodeURIComponent(name)}` };
            }
          }
          response = await fetch(selectedWorkbook.path);
        }
        if (cancelled) return;
        if (!response.ok || response.headers.get("content-type")?.includes("text/html")) {
          throw new Error("기본 파일을 불러오지 못했습니다.");
        }

        const arrayBuffer = await response.arrayBuffer();
        if (cancelled) return;
        const filename = response.headers.get("x-workbook-filename");
        if (processExcelData(arrayBuffer)) {
          setWorkbook(filename ? { path: workbookEndpoint, name: decodeURIComponent(filename) } : selectedWorkbook);
        }
      } catch {
        if (!cancelled) setError("기본 파일을 불러오지 못했습니다. 새로고침해 주세요.");
      } finally {
        if (!cancelled) setLoading(false);
      }
    };
    loadDefaultData();
    return () => { cancelled = true; };
  }, []);

  const processExcelData = (arrayBuffer: ArrayBuffer) => {
    try {
      const workbook = xlsx.read(arrayBuffer, { type: "array", sheetStubs: true });
      const firstSheetName = workbook.SheetNames[0];
      const worksheet = workbook.Sheets[firstSheetName];

      // Assuming headers are at the 7th row (index 6, so we skip first 6 rows)
      // { range: 6, raw: false } means skip 6 rows and use 7th row as headers, preserving date formats.
      const rawData = xlsx.utils.sheet_to_json(worksheet, {
        range: 6,
        raw: false,
      }) as Record<string, any>[];
      const matrix = xlsx.utils.sheet_to_json<string[]>(worksheet, {
        header: 1,
        range: 6,
        raw: false,
        defval: "",
        blankrows: true,
      });
      const headers = matrix[0] || [];
      const fieldIndex = (name: string) => headers.findIndex(
        (header) => String(header).replace(/\s+/g, "").includes(name),
      );
      const familyIndex = fieldIndex("제품군");
      const modelIndex = fieldIndex("모델명");
      const lotIndex = headers.findIndex((header) => String(header).replace(/\s+/g, "").toUpperCase() === "LOT");
      const symptomIndex = fieldIndex("부적합증상");
      const causeIndex = fieldIndex("발생원인");
      const sourceRows: RawRow[] = matrix.slice(1)
        .map((values, index) => ({
          rowNumber: index + 8,
          values: Array.from(values, (value) => String(value ?? "")),
          productFamily: String(values[familyIndex] ?? ""),
          modelName: String(values[modelIndex] ?? ""),
          symptom: String(values[symptomIndex] ?? ""),
          cause: String(values[causeIndex] ?? ""),
        }))
        .filter((row) => row.values.some((value) => value.trim()));
      const columns: RawColumn[] = Array.from(headers, (header, index) => ({
        index,
        label: String(header || xlsx.utils.encode_col(index)),
      })).filter((column) => headers[column.index] || sourceRows.some((row) => row.values[column.index]?.trim()));
      const sourceByRow = new Map(sourceRows.map((row) => [row.rowNumber, row]));
      const completionDateColumn = headers.find(
        (header) =>
          String(header).replace(/\s+/g, "") === "품질->제조(조치완료)",
      );
      const recurrenceIndex = fieldIndex("2차재불량발생일");
      const completionIndex = fieldIndex("품질->제조(조치완료)");
      const completedQuantityIndex = headers.findIndex((header) => /^(?:조치)?완료수량$/.test(String(header).replace(/\s+/g, "")));
      const numericMatrix = xlsx.utils.sheet_to_json<(string | number | null)[]>(worksheet, {
        header: 1, range: 6, raw: true, defval: null, blankrows: true,
      });
      const excelGreaterThan = (left: string | number | null, right: string | number | null) => {
        const a = left ?? 0;
        const b = right ?? 0;
        if (typeof a === typeof b) return a > b;
        return typeof a === "string";
      };
      const readCompletedQuantity = (rowIndex: number) => {
        const cell = worksheet[xlsx.utils.encode_cell({ r: rowIndex, c: completedQuantityIndex })];
        if (cell?.t === "e") return 0;
        if (cell?.t !== "z" && String(cell?.v ?? "").trim()) return Number(cell.v) || 0;
        // Some exports preserve the formula but leave its calculated value empty.
        const formula = cell?.f?.replace(/[\s$]/g, "").match(/^IF\(([A-Z]+\d+)>([A-Z]+\d+),([A-Z]+\d+),""\)$/i);
        if (!formula) return 0;
        const [left, right, quantity] = formula.slice(1).map((address) => worksheet[address.toUpperCase()]?.v ?? null);
        return excelGreaterThan(left, right) ? Number(quantity) || 0 : 0;
      };

      const recurrenceNote = /재\s*(?:불량|발생)|\d+\s*차\s*불량/;
      const parsedData: DefectData[] = [];

      for (const row of rawData) {
        let productFamily = row["제품군"];
        let quantity = row["수량"];
        let actionQty = row["조치수량"] || row["조치 수량"];
        let symptom = row["부적합 증상"] || row["부적합증상"];

        if (productFamily === undefined) {
          const k = Object.keys(row).find(
            (k) =>
              k.replace(/\s+/g, "").includes("제품군") || k.includes("Product"),
          );
          if (k) productFamily = row[k];
        }
        if (quantity === undefined) {
          const keys = Object.keys(row);
          const k = keys.find((key) => /^(발생수량|불량수량)$/.test(key.replace(/\s+/g, ""))) || keys.find(
            (k) =>
              (k.replace(/\s+/g, "").includes("수량") ||
                k.includes("Qty") ||
                k.includes("Quantity")) &&
              !/검사|조치|완료|inspection|action|completed/i.test(k),
          );
          if (k) quantity = row[k];
        }
        if (actionQty === undefined) {
          const k = Object.keys(row).find(
            (k) =>
              k.replace(/\s+/g, "").includes("조치수량") ||
              k.includes("Action"),
          );
          if (k) actionQty = row[k];
        }
        if (completedQuantityIndex >= 0) {
          actionQty = readCompletedQuantity(row.__rowNum__);
        } else if (completionDateColumn) {
          const completionDate = String(row[completionDateColumn] ?? "").trim();
          const values = numericMatrix[row.__rowNum__ - 6];
          const completed = recurrenceIndex >= 0
            ? excelGreaterThan(values?.[completionIndex] ?? null, values?.[recurrenceIndex] ?? null)
            : Boolean(completionDate && completionDate !== "-");
          actionQty = completed ? quantity : 0;
        }
        if (symptom === undefined) {
          const k = Object.keys(row).find(
            (k) =>
              k.replace(/\s+/g, "").includes("부적합증상") ||
              k.includes("Symptom"),
          );
          if (k) symptom = row[k];
        }

        if (symptom) {
          const sourceRow = sourceByRow.get(row.__rowNum__ + 1);
          const originalSymptom = String(symptom).trim();
          let symptomStr = originalSymptom
            .replace(/(?:\s*[/,:ㅡ-])?\s*(?:\([^()]*\)|\[[^\[\]]*\]|（[^（）]*）|【[^【】]*】)/g, (note) => recurrenceNote.test(note) ? " " : note)
            .replace(/(?:\s*[/,:-]\s*|\s+)(?:\d+\s*차\s*)?(?:재\s*(?:불량|발생)|\d+\s*차\s*불량).*$/s, "")
            .replace(/재\s*불량/g, " ")
            .replace(/\s+/g, " ")
            .trim() || originalSymptom;
          const productFamilyStr = productFamily
            ? String(productFamily).trim()
            : "-";

          if (/\bRF\s*Buffer\s*Fail\s*5\s*G\b/i.test(originalSymptom) ||
            /^(?:Con\s*TX\s*,?\s*RF\s*Fail\s*5\s*G|5\s*G\s*불량)$/i.test(symptomStr)) {
            symptomStr = "RF Buffer Fail 5G";
          } else if (
            symptomStr.includes("A/B") &&
            symptomStr.includes("채널") &&
            symptomStr.includes("편차")
          ) {
            symptomStr = "A/B 채널 편차 Fail";
          } else if (symptomStr.toUpperCase().includes("TX TUNE TEST")) {
            symptomStr = "TX Tune Test NG";
          } else if (
            symptomStr.includes("3.3") &&
            symptomStr.includes("쇼트")
          ) {
            symptomStr = "3.3V 쇼트";
          } else if (
            symptomStr.includes("영점") &&
            (symptomStr.includes("조정") || symptomStr.includes("조절"))
          ) {
            symptomStr = "영점조정 Fail";
          } else if (
            symptomStr.includes("온도") &&
            symptomStr.includes("튜닝")
          ) {
            symptomStr = "온도튜닝 Fail";
          } else if (symptomStr.includes("휘도")) {
            symptomStr = "휘도 Fail";
          }

          parsedData.push({
            productFamily: productFamilyStr,
            modelName: sourceRow?.modelName.trim() || "",
            lot: String(numericMatrix[row.__rowNum__ - 6]?.[lotIndex] ?? "").trim(),
            cause: sourceRow?.cause.trim() || "",
            originalSymptom,
            quantity: Number(quantity) || 0,
            actionQuantity: Number(actionQty) || 0,
            symptom: symptomStr,
          });

        }
      }

      if (parsedData.length === 0) {
        setError(
          "파일에서 데이터를 읽을 수 없거나 '부적합 증상' 열이 없습니다. 7번째 행에 헤더가 있는지 확인해주세요.",
        );
        return false;
      }

      setData(parsedData);
      setRawRows(sourceRows);
      setRawColumns(columns);
      setSheetName(firstSheetName);
      setFilters({ ...emptyFilters });
      setRawQuery("");
      setDetailFamily("");
      setCompletionAvailable(completedQuantityIndex >= 0 || Boolean(completionDateColumn) || headers.some((header) => /조치\s*수량|Action/.test(String(header))));
      setError(null);
      return true;
    } catch (err: any) {
      setError("파일을 분석하는 중 오류가 발생했습니다: " + err.message);
      return false;
    }
  };

  const filteredData = useMemo(() => data.filter((row) => matchesFilters({ ...row, symptom: row.originalSymptom }, filters)), [data, filters]);
  const filteredRawRows = useMemo(() => rawRows.filter((row) => matchesFilters(row, filters)), [rawRows, filters]);
  const families = useMemo(() => Array.from(new Set<string>(rawRows.map((row) => row.productFamily.trim()).filter(Boolean))).sort((a, b) => a.localeCompare(b, "ko")), [rawRows]);
  const models = useMemo(() => Array.from(new Set<string>(rawRows.filter((row) => !filters.productFamily || row.productFamily.trim() === filters.productFamily).map((row) => row.modelName.trim()).filter(Boolean))).sort((a, b) => a.localeCompare(b, "ko")), [rawRows, filters.productFamily]);
  const changeFilters = (next: SearchFilters) => {
    setFilters(next.productFamily !== filters.productFamily ? { ...next, modelName: "" } : next);
    if (Object.values(next).every((value) => !value)) setRawQuery("");
  };
  const exportResults = () => {
    const workbook = xlsx.utils.book_new();
    if (activeTab === "family") {
      const detail = getFamilyDetails(filteredData, detailFamily);
      const symptoms = [["제품군", "부적합 증상", "발생 건수", "불량 수량", "조치 완료 수량"], ...detail.symptoms.map((row) => [detail.summary?.name, row.name, row.records, row.quantity, completionAvailable ? row.completed : ""])];
      const rows = [["제품군", "제품명", "LOT", "부적합 증상 원문", "발생원인", "불량 수량", "조치 완료 수량"], ...detail.rows.map((row) => [detail.summary?.name, row.modelName, row.lot, row.originalSymptom, row.cause, row.quantity, completionAvailable ? row.actionQuantity : ""])];
      xlsx.utils.book_append_sheet(workbook, xlsx.utils.aoa_to_sheet(symptoms), "증상별 집계");
      xlsx.utils.book_append_sheet(workbook, xlsx.utils.aoa_to_sheet(rows), "상세 내역");
      xlsx.writeFile(workbook, "제품군별_불량상세.xlsx");
      return;
    }
    if (activeTab === "lot") {
      const lots = getLotRates(filteredData);
      const rows = [["제품군", "제품명", "LOT", "LOT 수량", "불량 증상", "불량 수량", "불량률"], ...lots.map((lot) => [lot.productFamily, lot.modelName, lot.lot, lot.capacity, lot.symptoms, lot.quantity, lot.rate])];
      const sheet = xlsx.utils.aoa_to_sheet(rows);
      lots.forEach((_, index) => { sheet[xlsx.utils.encode_cell({ r: index + 1, c: 6 })].z = "0.00%"; });
      xlsx.utils.book_append_sheet(workbook, sheet, "LOT별 불량률");
      xlsx.writeFile(workbook, "LOT별_불량률.xlsx");
      return;
    }
    const columns = rawColumns.filter((column) => column.label.replace(/\s+/g, "") !== "검사수량");
    const exportRows = activeTab === "raw" ? filteredRawRows.filter((row) => matchesRawSearch(columns.map((column) => row.values[column.index] || ""), rawQuery)) : filteredRawRows;
    const rows = [columns.map((column) => column.label), ...exportRows.map((row) => columns.map((column) => row.values[column.index] || ""))];
    xlsx.utils.book_append_sheet(workbook, xlsx.utils.aoa_to_sheet(rows), "검색 결과");
    xlsx.writeFile(workbook, "불량분석_검색결과.xlsx");
  };
  return (
    <Dashboard data={filteredData} totalRows={data.length} rawRows={filteredRawRows} columns={rawColumns}
      filters={filters} onFilters={changeFilters} families={families} models={models}
      activeTab={activeTab} onTab={setActiveTab} fileName={workbook?.name ?? null} sheetName={sheetName}
      detailFamily={detailFamily} onDetailFamily={setDetailFamily}
      loading={loading} error={error} completionAvailable={completionAvailable}
      workbook={workbook} onExport={exportResults} rawQuery={rawQuery} onRawQuery={setRawQuery} />
  );
}
