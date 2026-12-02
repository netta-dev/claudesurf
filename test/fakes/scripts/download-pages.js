module.exports = (fake) => {
  fake.site['http://fake.test/bill'] = { download: { file: 'bill.pdf' } };
};
