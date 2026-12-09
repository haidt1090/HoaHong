import ExcelJS from 'exceljs';

export async function exportCatalog(headers,rows,extraSheets = [],sheetName = 'Danh mục thuốc') {
  const workbook = new ExcelJS.Workbook();
  const widths = [20,40,21,16,25,25,17,18,19,17,34,17,17];
  for (const definition of [{name:sheetName,headers,rows},...extraSheets]) {
    const sheet = workbook.addWorksheet(definition.name,{views:[{state:'frozen',ySplit:1}]});
    sheet.columns = definition.headers.map((header,i) => ({header,width:widths[i] || 21}));
    sheet.addRows(definition.rows);
    sheet.getRow(1).eachCell(cell => {
      cell.fill = {type:'pattern',pattern:'solid',fgColor:{argb:'FF113640'}};
      cell.font = {bold:true,color:{argb:'FFFFFFFF'}};
    });
  }
  return Buffer.from(await workbook.xlsx.writeBuffer());
}

function cellValue(cell) {
  const value = cell.value;
  if (value instanceof Date) return value.toISOString().slice(0,10);
  if (value && typeof value === 'object') {
    if ('formula' in value || 'sharedFormula' in value) {
      return value.result instanceof Date ? value.result.toISOString().slice(0,10) : value.result ?? '';
    }
    return cell.text;
  }
  return value ?? '';
}

export async function readCatalog(bytes) {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(bytes);
  const sheet = workbook.worksheets[0];
  if (!sheet) return [];
  if (sheet.rowCount > 10001 || sheet.columnCount > 40) throw Error('Tệp hỗ trợ tối đa 10.000 dòng danh mục và 40 cột.');
  return Array.from({length:sheet.rowCount},(_,index) => {
    const row = sheet.getRow(index+1);
    return Array.from({length:sheet.columnCount},(_,column) => cellValue(row.getCell(column+1)));
  });
}
